import { setRoutine, schedulesForCell } from './routines.js';
import { missedInput } from './missed-input.js';
import { reportCiWait } from './ci-waits.js';
import { hasBlockingPrerequisite } from './human-wait.js';
import { setPickup, pickupState } from './pickup.js';
import { collectWatchdog, watchdogSettings } from './watchdog.js';
import { DRIFT_KINDS } from './thread-drift.js';
import { closeoutContext, queueCloseouts, resolveCloseout } from './closeouts.js';
import { reviewPolicy } from './review-policy.js';
import { attachmentsFor, deriveActivity } from './bead-sessions.js';
import { optionsSchema as buildOptionsSchema } from './request-options.js';
import { questionsSchema as buildQuestionsSchema, questionRewriteSchema as buildQuestionRewriteSchema } from './request-questions.js';
import * as requests from './requests.js';
import { reportPrWait, waitingProjection } from './waiting.js';
import { notifyMergeWaitHandoff } from './merge-wait.js';
import { capacity, RESERVED_LAUNCH_STATES } from './admission.js';
import { isUntracked, sleepingReason } from './tracking.js';
import { OPEN_REVIEW_STATES, reviewFields } from './review-state.js';
import { spawnWorker, reconcileWorkerLaunch } from './workers.js';
import { requestReview, reviewVerdict, cancelReview } from './reviews.js';
import { resolveCaller, participation } from './access.js';
import * as ops from './ops.js';
import { HiveError } from './ops.js';
import { sessionSummary, ACTIVE_LAUNCH } from './sessions.js';
import { handoffQueen } from './queen-handoff.js';
import { ungovernedDescendants } from './tracking.js';
import { externalWatchAttention, watchFields } from './external-watch.js';
import { BLOCKED_STATUS_HELP, descendantIds, openDescendants, LINK_TYPES, OUTCOMES, SETTABLE_STATUSES, RELEASE_STATUSES } from './bead-model.js';
import { cellContextConversation, topicHistory, publish, acknowledgeInput, updateThread, setOriginTopic, topicsToRetitle, retitleBacklog } from './conversation.js';

const KNOWN_CODES = new Set(['access', 'invalid', 'conflict', 'refused', 'uncertain', 'partial', 'failed', 'busy', 'setup-required', 'metadata-unavailable']);

function withHiveIds(value) {
  if (Array.isArray(value)) return value.map(withHiveIds);
  if (!value || typeof value !== 'object') return value;
  return { ...Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withHiveIds(item)])),
    ...(Object.hasOwn(value, 'cell_id') ? { hive_id: value.cell_id } : {}) };
}

function result(structuredContent) {
  structuredContent = withHiveIds(structuredContent);
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }], structuredContent };
}

function error(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function resolveHiveId(args) {
  if (args.hive_id && args.cell_id && args.hive_id !== args.cell_id) return false;
  args.cell_id = args.hive_id ?? args.cell_id;
  return true;
}

function schemaContext(z) {
  const fileAttachments = z.array(strictObject({ file: z.string().min(1).max(100), alt: z.string().max(500).optional() })).max(4).optional();

  const hiveIdArg = z.string().min(1).max(80).optional().describe('Hive id. Optional when you take part in exactly one enabled hive.');
  const cellIdArg = hiveIdArg.describe('Legacy alias for hive_id. If both are supplied they must agree.');

  function hiveInput(shape) {
    return strictObject({ hive_id: hiveIdArg, cell_id: cellIdArg, ...shape }).refine(
      args => !args.hive_id || !args.cell_id || args.hive_id === args.cell_id,
      { message: 'hive_id and cell_id must agree.', path: ['hive_id'] },
    );
  }

  const beadId = z.string().min(1).max(80);

  function strictObject(shape) {
    return z.object(shape, {
      error(issue) {
        if (issue.code !== 'unrecognized_keys') return undefined;
        const aliases = { parent_id: ['parent'], parent_key: ['parent'], key: ['ref'], description: ['summary', 'goal'] };
        return issue.keys.map((key) => {
          const suggestion = (Object.hasOwn(aliases, key) ? aliases[key] : []).filter((field) => Object.hasOwn(shape, field)).join(' or ');
          return `Unknown field "${key}"${suggestion ? `; use ${suggestion}` : ''}`;
        }).join('. ');
      },
    }).strict();
  }

  const evidenceSchema = strictObject({
    label: z.string().min(1).max(200).describe('Short label, e.g. "PR #12 merged" or "Failing test output". Labels beginning with "Review " are reserved for managed verdict receipts.'),
    url: z.string().max(2000).optional().describe('http(s) link, if any.'),
    detail: z.string().max(2000).optional().describe('Optional Markdown detail.'),
    kind: z.string().max(40).optional().describe('e.g. note, test, review, merge, pr, decision. Merge evidence requires the PR URL; Hive merges require merged_head matching the latest approved review.'),
    merged_head: z.string().regex(/^[a-fA-F0-9]{40}$/).optional().describe('Full merged PR head SHA (not the merge commit). Required for Hive merge evidence; must equal the latest approved review commit.'),
  });

  const sessionLinkArgs = {
    session_id: z.string().uuid().optional().describe('Board session the human should act on. Adds an in-app Open session link; sends nothing to it. Pass this when asking the human to approve a command or act in a specific session.'),
    session_label: z.string().min(1).max(200).optional().describe('Optional link label, defaults to Open session. Requires session_id.'),
  };

  const workerArgs = {
    bead_id: beadId,
    intent: z.string().min(1).max(20000).describe('Bounded brief for the worker or reviewer.'),
    cwd: z.string().max(2000).optional(),
    agent: z.string().max(80).optional(),
    model: z.string().max(200).optional(),
    effort: z.string().max(80).optional(),
    auto_compact_tokens: z.number().int().positive().optional(),
    codex_approval: z.enum(['on-request', 'never']).optional().describe('Codex approval policy when the hive uses Use my Codex config; omitted leaves core defaults unchanged. An explicit hive Codex approvals setting takes precedence. Valid values are ignored for other agents. Cannot change a retained reviewer\'s configuration.'),
    worktree: strictObject({ branch: z.string().optional(), folderName: z.string().optional(), auto: z.boolean().optional(), base: z.string().optional() }).optional(),
    thread_id: z.string().max(80).optional().describe('Conversation topic (thr_…) this work continues. Recorded as the cell\'s originating topic and given to every session launched on it, which passes it as thread_id when posting or asking about this subject.'),
  };

  const reviewArgs = {
    reviewer_session_id: z.string().min(1).max(200).optional().describe('Retained reviewer already bound to this cell. With a new commit after approved or changes_requested, opens a fresh round and mails that session without launching another. Cannot be combined with agent, model, effort, override_reason or codex_approval.'),
    commit: z.string().min(1).max(80).optional().describe('SHA to review (role review).'),
    pr_url: z.string().min(1).max(2000).optional().describe('Role review: the PR the commit belongs to, when the cell has several PRs. Omit to infer it from the commit.'),
    override_reason: z.string().min(1).max(1000).optional().describe('Queen/coordinator only: required to use an agent, model or effort other than the hive review policy for a review. Recorded on the review.'),
  };

  const requestIdArg = z.string().regex(/^hreq_[0-9a-f]{12}$/);

  const requestRevisionArgs = {
    request_id: requestIdArg,
    revision: z.number().int().positive().describe('Current request revision from Hive.'),
    route_revision: z.number().int().positive().describe('Current route revision from Hive.'),
  };

  const optionsSchema = buildOptionsSchema(z);
  const questionsSchema = buildQuestionsSchema(z);
  const questionRewriteSchema = buildQuestionRewriteSchema(z);
  return { z, strictObject, hiveInput, fileAttachments, hiveIdArg, cellIdArg, beadId, evidenceSchema, sessionLinkArgs, workerArgs, reviewArgs, requestIdArg, requestRevisionArgs, optionsSchema, questionsSchema, questionRewriteSchema };
}

export function hiveTool(spec, run) {
  const inputSchema = ({ host }) => {
    const context = schemaContext(host.schema.z);
    return context.hiveInput(typeof spec.inputSchema === 'function' ? spec.inputSchema(context) : spec.inputSchema);
  };
  return {
    ...spec,
    inputSchema,
    async handler({ host, caller }, args = {}) {
      const parsed = inputSchema({ host }).safeParse(args);
      if (!parsed.success) return error(`Hive: invalid input: ${parsed.error.message}`);
      args = parsed.data;
      if (!resolveHiveId(args)) return error('Hive: hive_id and cell_id must agree.');
      const rt = host?.stores?.hive;
      if (!rt) return error('Hive is not active.');
      try {
        const actor = resolveCaller(rt, host, caller, args.cell_id);
        const out = await run({ rt, host, actor, args });
        if (!['hive_context', 'hive_ready', 'hive_list_my_requests'].includes(spec.name)) rt.pickup?.schedule();
        return result(out);
      } catch (err) {
        if (err && KNOWN_CODES.has(err.code)) return error(`${err.code === 'access' ? 'Not permitted' : 'Hive'}: ${err.message}`);
        rt.log(`hive: tool ${spec.name} failed: ${err?.stack || err}`);
        return error('Hive hit an internal error; nothing is known to have changed. Tell the human rather than retrying repeatedly.');
      }
    },
  };
}

const reviewBrief = r => r && {
  id: r.id, state: r.state, round: r.round, commit: r.commit, prUrl: r.prUrl, reviewerSessionId: r.reviewerSessionId,
  ...(r.verdict ? { verdict: { value: r.verdict.value, by: r.verdict.by, at: r.verdict.at, ...(r.verdict.carriedFrom ? { carriedFrom: r.verdict.carriedFrom } : {}) } } : {}),
  ...(r.carry ? { carry: { from: r.carry.from, to: r.carry.to, prUrl: r.carry.prUrl, at: r.carry.at } } : {}),
};

function compactBead(rt, b, { full, cell, brief = false }) {
  const review = reviewFields(rt, b.id);
  b = { ...b, ...review };
  const out = {
    ...review,
    ...(brief && review.review ? { review: reviewBrief(review.review) } : {}),
    waiting_for_review: OPEN_REVIEW_STATES.has(b.reviewState),
    pickup: pickupState(rt, rt.host, cell, b),
    bead_id: b.id,
    parent_id: b.parentId,
    title: b.title,
    kind: b.kind,
    status: b.status,
    untracked: isUntracked(rt.host, rt.snapshots.graph, b),
    owner_session_id: b.ownerSessionId,
    assignee: b.assignee,
    next_action: b.nextAction || undefined,
    waiting_for: b.waitingFor || undefined,
    ci_wait: rt.metadata.read().ciWaits?.[b.id] || undefined,
    resume: b.resume || undefined,
    proposed: b.proposed || undefined,
    ...watchFields(rt, b),
    waiting_on: ops.waitingOn(rt, b.id),
    outcome: b.outcome || undefined,
    evidence_count: b.evidence.length,
    updated_at: b.updatedAt,
  };
  if (full) {
    out.goal = b.goal || undefined;
    out.acceptance = b.acceptance || undefined;
    out.summary = b.summary || undefined;
    if (!brief) out.evidence = b.evidence.slice(-10);
    out.attached_sessions = attachmentsFor(rt, rt.host, b.id);
    out.activity = deriveActivity(rt, rt.host, cell, b).state || undefined;
  }
  const below = b.status === 'closed' ? [] : openDescendants(rt.snapshots.graph.beads, b.id);
  if (below.length) out.open_descendants = below.length;
  if (!out.waiting_on.length) delete out.waiting_on;
  return out;
}

function scopedBeadId(rt, actor, explicit) {
  const { beads } = rt.snapshots.graph;
  const ids = descendantIds(beads, actor.cell.rootBeadId);
  const candidates = new Set([
    ...[...ids].filter(id => beads[id]?.status !== 'closed' && beads[id]?.ownerSessionId === actor.sessionId),
    ...(rt.metadata.read().bindings[actor.cell.id] || []).filter(b => b.active && b.sessionId === actor.sessionId && ids.has(b.beadId)).map(b => b.beadId),
  ]);
  const id = explicit || (candidates.size === 1 ? [...candidates][0] : null);
  if (!id) throw new HiveError('Scope bead needs bead_id when you have no claimed or bound cell, or more than one.');
  if (!ids.has(id) || !beads[id]) throw new HiveError('Unknown cell in this hive.');
  return id;
}

function beadContext(rt, host, actor, beadId, conversation) {
  const cell = actor.cell;
  const { beads, edges } = rt.snapshots.graph;
  const ids = descendantIds(beads, cell.rootBeadId);
  const focus = beads[beadId];
  const parents = [];
  const seen = new Set([beadId]);
  for (let id = focus.parentId; ids.has(id) && beads[id] && !seen.has(id); id = beads[id]?.parentId) {
    seen.add(id);
    parents.push(beads[id]);
  }
  const brief = b => ({ bead_id: b.id, parent_id: b.parentId, title: b.title, kind: b.kind, status: b.status });
  const links = edges.filter(e => e.dependent === beadId || e.prerequisite === beadId)
    .map(e => ({ dependent: e.dependent, prerequisite: e.prerequisite, type: e.type, blocking: e.blocking }));
  const linked = new Set(links.flatMap(e => [e.dependent, e.prerequisite]));
  linked.delete(beadId);
  const bindings = (rt.metadata.read().bindings[cell.id] || []).filter(b => b.active && b.sessionId === actor.sessionId);
  return {
    cell: { cell_id: cell.id, task_id: cell.taskId, task_name: host.tasks.get(cell.taskId)?.name || '', root_bead_id: cell.rootBeadId, queen_session_id: cell.queenSessionId, goal: beads[cell.rootBeadId]?.goal || '', acceptance: beads[cell.rootBeadId]?.acceptance || '', setup: cell.setup?.state || null },
    you: { session_id: actor.sessionId, role: actor.role, claims: [...ids].filter(id => beads[id]?.status !== 'closed' && beads[id]?.ownerSessionId === actor.sessionId), bindings: bindings.map(b => ({ bead_id: b.beadId, role: b.role })) },
    focus: compactBead(rt, focus, { full: true, cell }),
    parents: parents.map(brief),
    links,
    linked_beads: [...linked].filter(id => ids.has(id) && beads[id]).map(id => brief(beads[id])),
    ...conversation,
    ...requests.requestContext(rt, actor, { bead_id: beadId }),
    snapshot: { loaded_at: rt.snapshots.current.loadedAt, error: rt.snapshots.current.error, backend: rt.beads.status.state, ...(rt.beads.status.warning ? { backend_warning: rt.beads.status.warning } : {}) },
  };
}

export function spawnRestriction(doc, sid) {
  const l = Object.values(doc.workerLaunches || {}).find((x) => x.sessionId === sid) || Object.values(doc.launches || {}).find((x) => x.sessionId === sid);
  if (!l) return 'launch restrictions not applied';
  return l.restriction === 'denied' ? 'denied' : 'unrestricted';
}

function keepAwakeContext(status) {
  if (!status) return null;
  return { holding: status.holding, enabled: status.enabled, ac_only: status.acOnly, power: status.power, reason: status.detail };
}

const COMPACT_RECENT_MESSAGES = 5;
const COMPACT_RECENTLY_CLOSED = 10;
const CLOSE_REASON_CHARS = 160;

function recentlyClosed(closed) {
  const stamp = (b) => String(b.closedAt || b.updatedAt || '');
  return [...closed].sort((a, b) => stamp(b).localeCompare(stamp(a))).slice(0, COMPACT_RECENTLY_CLOSED);
}

function closedRow(b) {
  const line = String(b.closeReason || b.summary || '').split('\n')[0].trim();
  const reason = b.outcome && line.startsWith(`${b.outcome}: `) ? line.slice(b.outcome.length + 2) : line;
  return {
    bead_id: b.id,
    title: b.title,
    parent_id: b.parentId,
    closed_at: b.closedAt || undefined,
    outcome: b.outcome || undefined,
    reason: reason.length > CLOSE_REASON_CHARS ? `${reason.slice(0, CLOSE_REASON_CHARS - 1)}…` : reason || undefined,
  };
}
const COMPACT_HINT = 'Compact view. Detail reads: hive_context scope bead with bead_id (any cell, open or closed), recently_closed lists the 10 most recently closed cells; include_closed for all closed cells, history for a topic\'s messages, hive_read_request for one request in full, detail full for everything.';

export async function buildContext(rt, host, actor, { include_closed = false, bead_id, scope = 'cell', retitle_backlog = false, detail = 'full', history } = {}) {
  await rt.snapshots.refresh();
  if (history) return { cell_id: actor.cell.id, history: topicHistory(rt, host, actor, history) };
  if (scope === 'bead') {
    actor = resolveCaller(rt, host, actor.sessionId, actor.cell.id);
    bead_id = scopedBeadId(rt, actor, bead_id);
  }
  const compact = scope !== 'bead' && detail === 'compact';
  const out = await cellContextConversation(rt, host, actor, scope === 'bead' ? { bead_id } : compact ? { recent: COMPACT_RECENT_MESSAGES } : {}, (conversation, actor) => {
    if (scope === 'bead') return beadContext(rt, host, actor, bead_id, conversation);
    const cell = actor.cell;
    const { beads, edges } = rt.snapshots.graph;
    const task = host.tasks.get(cell.taskId);
    const ids = cell.rootBeadId && beads[cell.rootBeadId] ? descendantIds(beads, cell.rootBeadId) : new Set();
    const all = [...ids].map((id) => beads[id]).filter(Boolean);
    const open = all.filter((b) => b.status !== 'closed');
    const closed = all.filter((b) => b.status === 'closed').sort((a, b) => String(b.closedAt).localeCompare(String(a.closedAt)));
    const doc = rt.metadata.read();
    const launches = Object.values(doc.launches || {}).filter(l => l.cellId === cell.id);
    const currentLaunch = launches.findLast(l => l.sessionId === cell.queenSessionId && !l.superseded && !['abandoned', 'dismissed'].includes(l.state));
    const launchDecision = l => ({ ...l, handoverSourceSessionId: l.handoverSourceSessionId || null, archiveSourceAfterHandover: Boolean(l.handoverSourceSessionId) && l.archiveSourceAfterHandover === true });
    const bindings = (doc.bindings[cell.id] || []).filter((b) => b.active);
    const sessionIds = new Set([cell.queenSessionId, ...open.map((b) => b.ownerSessionId), ...bindings.map((b) => b.sessionId)].filter(Boolean));
    for (const s of host.sessions.forTask(cell.taskId)) sessionIds.add(s.sessionId);
    const sessions = [...sessionIds].slice(0, 60).map((sid) => ({
      ...sessionSummary(host, sid),
      role: sid === cell.queenSessionId ? 'queen' : bindings.find((b) => b.sessionId === sid)?.role || (host.sessions.get(sid)?.taskId === cell.taskId ? 'task member' : 'bound'),
      bound_beads: bindings.filter((b) => b.sessionId === sid && b.beadId).map((b) => b.beadId),
      claims: open.filter((b) => b.ownerSessionId === sid).map((b) => b.id),
      spawn_tools: spawnRestriction(doc, sid),
    }));
    const stale = [...new Set(open.map((b) => b.ownerSessionId).filter(Boolean))].map((sid) => ({ ...sessionSummary(host, sid), claims: open.filter((b) => b.ownerSessionId === sid).map((b) => b.id) })).filter((s) => !s.known || s.archived || s.status === 'exited' || sleepingReason(s));
    const ops_ = Object.values(doc.operations)
      .filter((op) => op.cellId === cell.id && ops.needsSettling(op))
      .map((op) => ({ op_id: op.id, kind: op.kind, state: op.state, summary: op.summary, actor: op.actor, error: op.error, bead_ids: op.beadIds, expected: ops.finishIntent(op) || op.intent || undefined, release_step: op.releaseStep, queen_told: ops.noticeReceipts(op)[cell.queenSessionId]?.state }));
    const crossEdges = edges.filter((e) => ids.has(e.dependent) !== ids.has(e.prerequisite) && (ids.has(e.dependent) || ids.has(e.prerequisite)));
    const focus = bead_id && beads[bead_id] && ids.has(bead_id) ? beads[bead_id] : null;
    const pullRequests = waitingProjection(rt, cell, ids).pullRequests;
    const openPullRequests = pullRequests.filter(pr => pr.state !== 'MERGED' && pr.state !== 'CLOSED');
    return {
      ...(compact ? { detail: 'compact', note: COMPACT_HINT } : {}),
      cell: {
        cell_id: cell.id,
        task_id: cell.taskId,
        task_name: task?.name || '',
        root_bead_id: cell.rootBeadId,
        queen_session_id: cell.queenSessionId,
        goal: cell.rootBeadId ? beads[cell.rootBeadId]?.goal || '' : '',
        acceptance: cell.rootBeadId ? beads[cell.rootBeadId]?.acceptance || '' : '',
        watchdog_settings: watchdogSettings(cell),
        review_policy: reviewPolicy(cell),
        codex_approvals: cell.codexApprovals || 'config',
        keep_awake: keepAwakeContext(rt.keepAwake?.status),
        queen_instructions: cell.queenInstructions || '',
        setup: cell.setup?.state || null,
      },
      you: {
        session_id: actor.sessionId,
        role: actor.role,
        other_cells: participation(rt, host, actor.sessionId).filter((p) => p.cell.id !== cell.id).map((p) => ({ cell_id: p.cell.id, role: p.role })),
        claims: open.filter((b) => b.ownerSessionId === actor.sessionId).map((b) => b.id),
        bindings: bindings.filter((b) => b.sessionId === actor.sessionId).map((b) => ({ bead_id: b.beadId, role: b.role })),
      },
      queen_launch: currentLaunch ? launchDecision(currentLaunch) : null,
      ...(compact ? { queen_launches_total: launches.length } : { queen_launches: launches.slice(-20).map(l => ({ ...launchDecision(l), historical: l.id !== currentLaunch?.id })) }),
      focus: focus ? compactBead(rt, focus, { full: true, cell }) : undefined,
      beads: open.map((b) => compactBead(rt, b, { full: true, cell, brief: compact })),
      ...(compact && !include_closed ? {} : { closed_beads: (include_closed ? closed : closed.slice(0, 20)).map((b) => compactBead(rt, b, { full: false, brief: compact })) }),
      closed_count: closed.length,
      ...(compact ? { recently_closed: recentlyClosed(closed).map(closedRow) } : {}),
      pull_requests: compact ? openPullRequests : pullRequests,
      ...(compact ? { pull_requests_omitted: pullRequests.length - openPullRequests.length } : {}),
      links: edges.filter((e) => ids.has(e.dependent) && ids.has(e.prerequisite)).map((e) => ({ dependent: e.dependent, prerequisite: e.prerequisite, type: e.type, blocking: e.blocking })),
      cross_cell_links: crossEdges.map((e) => ({ dependent: e.dependent, prerequisite: e.prerequisite, type: e.type })),
      sessions,
      capacity: capacity(rt),
      attention: {
        ...(actor.role === 'queen' ? { missed_input: missedInput(doc, cell) } : {}),
        ...(actor.role === 'queen' ? { topics_to_retitle: topicsToRetitle(doc, cell.id) } : {}),
        watchdog: collectWatchdog(rt, host, cell).filter(flag => actor.role === 'queen' || !DRIFT_KINDS.has(flag.kind)),
        external_watches: externalWatchAttention(rt, cell),
        workstreams_needing_refresh: Object.values(doc.workstreamRefresh || {}).filter(entry => entry.cellId === cell.id && ids.has(entry.bead_id) && beads[entry.bead_id]?.kind === 'workstream' && beads[entry.bead_id].status !== 'closed'),
        waiting_beads: open.filter((b) => hasBlockingPrerequisite(rt.snapshots.graph, b.id)).map((b) => ({ bead_id: b.id, title: b.title, status: b.status, owner_session_id: b.ownerSessionId, waiting_for: b.waitingFor })),
        in_progress_without_owner: open.filter((b) => b.status === 'in_progress' && !b.assignee).map((b) => ({ bead_id: b.id, title: b.title, next_action: b.nextAction || undefined })),
        untracked_beads: open.filter((b) => isUntracked(host, rt.snapshots.graph, { ...b, ...reviewFields(rt, b.id) })).map((b) => ({ bead_id: b.id, title: b.title, owner_session_id: b.ownerSessionId })),
        untracked_sessions: sessions.filter((s) => s.session_id !== cell.queenSessionId && s.known && !s.archived && s.status !== 'exited' && !s.claims.length && !Object.values(doc.reviews || {}).some((r) => OPEN_REVIEW_STATES.has(r.state) && r.reviewerSessionId === s.session_id)).map((s) => ({ session_id: s.session_id, status: s.status, note: 'No claimed open bead; sessions started outside Hive are untracked until claimed.' })),
        untracked_descendants: ungovernedDescendants(rt, host, cell, open),
        worker_launches_to_reconcile: Object.values(doc.workerLaunches || {}).filter((l) => l.cellId === cell.id && RESERVED_LAUNCH_STATES.has(l.state)),
        reviews_awaiting_verdict: Object.values(doc.reviews || {}).filter((r) => r.cellId === cell.id && OPEN_REVIEW_STATES.has(r.state)),
        operations_to_reconcile: ops_,
        operations_note: ops_.length ? 'Writes that did not finish cleanly. Hive checks the store for each one\'s requested final state and settles it on its own when that state is there. For the rest, find out what happened (the holder of an item finishes it; never repeat a write blindly or take over a claim), then the queen or a coordinator records it with hive_reconcile_operation. This is bookkeeping for the agents, not a question for the human.' : undefined,
        claims_held_by_inactive_sessions: stale.map((s) => ({ session_id: s.session_id, claims: s.claims, status: s.known ? (s.archived ? 'archived' : sleepingReason(s) || s.status) : 'unknown' })),
        closeouts: closeoutContext(rt, host, cell),
        ...(compact ? { queen_launches_to_reconcile: launches.filter(l => ACTIVE_LAUNCH.has(l.state)).map(l => ({ id: l.id, state: l.state, session_id: l.sessionId, generation: l.generation, superseded: l.superseded || undefined, error: l.error || undefined, created_at: l.createdAt, updated_at: l.updatedAt })) } : {}),
        ...(compact ? { ci_waits: Object.values(doc.ciWaits || {}).filter(w => w.cellId === cell.id && !w.acknowledgedAt).map(w => ({ ...w, bead_status: beads[w.beadId]?.status || 'unknown' })) } : {}),
        note: stale.length ? 'A session that stopped, went idle or was archived has not finished its work. Check its last state before releasing or reassigning a claim; never close a bead just because its session stopped.' : undefined,
      },
      schedules: schedulesForCell(rt, cell.id),
      ...conversation,
      ...requests.requestContext(rt, actor, { compact }),
      snapshot: { loaded_at: rt.snapshots.current.loadedAt, error: rt.snapshots.current.error, backend: rt.beads.status.state, ...(rt.beads.status.warning ? { backend_warning: rt.beads.status.warning } : {}) },
    };
  });
  return retitle_backlog ? { ...out, retitle_backlog: retitleBacklog(rt, resolveCaller(rt, host, actor.sessionId, actor.cell.id)) } : out;
}


export const contextTool = hiveTool({
  name: 'hive_context',
  description: 'Read your Hive. The default compact view gives its goal and acceptance, the human\'s queen instructions (how the queen should work), your role, every open cell (status, owner, summary, next action, waits, review state, CI wait), links, PRs that are not merged or closed, the sessions involved and their AW status, and every attention item: watchdog items, operations and worker or queen launches to reconcile, closeouts, reviews awaiting verdict, unacknowledged CI waits, and for the queen human input not yet taken on board, human messages still awaiting your answer under awaiting_response, messages the human withdrew under withdrawn_by_human (do not answer those), queued requests in full, unsettled requests as receipts, and human answers to queen requests not yet acted on under answers_awaiting_action. Request lists are never trimmed. recently_closed gives the 10 most recently closed cells, each with id, title, parent, closed time, outcome and a one-line reason. Other closed cells, other PRs, older messages and settled requests stay out: use scope bead with a bead_id, include_closed, history for one topic, hive_read_request for one request, or detail full for the whole snapshot. Call it first when you start or resume. Workers and reviewers: use scope: \'bead\' with your bead_id for only that cell, its parent chain, direct links, visible topics, requests and reviews, and your own claims/bindings. The queen\'s attention.topics_to_retitle lists Hive-named topics with a human message still awaiting its answer: rename each in the turn you answer it. Any participant clearing older Hive-named topics passes retitle_backlog: true.',
  inputSchema: ({ z, beadId, strictObject }) => ({
    scope: z.enum(['cell', 'bead']).optional().describe('Scope cell (default) reads the whole hive, compact unless detail is full. Workers use scope bead for a bounded cell read; bead_id defaults to your single claimed or bound cell, otherwise it is required.'),
    include_closed: z.boolean().optional().describe('Hive scope only: include every closed cell. Otherwise the compact view lists only the 10 most recent as short recently_closed rows and detail full shows the 20 most recent.'),
    bead_id: beadId.optional().describe('Cell to focus on. With scope bead, restrict the read to this cell; otherwise also return it in full as focus.'),
    retitle_backlog: z.boolean().optional().describe('Also return retitle_backlog: topics the human started that still carry Hive\'s automatic name and that the queen has already answered, newest first, for renaming with hive_update_thread.'),
    detail: z.enum(['compact', 'full']).optional().describe('Hive scope only. compact (default) keeps every attention item, open cells with goal and acceptance but without evidence, PRs not merged or closed, the last few messages, unsettled requests and short rows for the 10 most recently closed cells; other closed cells, other PRs, older messages and settled requests are left to detail reads. full returns everything as before.'),
    history: strictObject({
      thread_id: z.string().min(1).max(80),
      before: z.string().min(1).max(80).optional().describe('message_id to page back from; use next_before from the previous page.'),
      limit: z.number().int().min(1).max(50).optional().describe('Messages to return, newest last. Default 20.'),
    }).optional().describe('Read one topic\'s messages instead of the hive snapshot: returns only this bounded history.'),
  }),
}, ({ rt, host, actor, args }) => buildContext(rt, host, actor, { ...args, detail: args.detail ?? 'compact' }));

export const routineTool = hiveTool({
  name: 'hive_set_routine',
  description: 'Queen only: create or edit a scheduled routine in the conversation panel Schedules view. Schedules are records outside the work graph. By default each schedule posts into its own "Scheduled: <name>" topic; set schedule.thread_id to an existing topic in this hive that the human can see to post there instead (null or \'\' goes back to its own topic). Hive never renames, re-anchors or deletes a chosen topic, and deleting the schedule leaves it as it is. If the chosen topic is no longer available when the schedule fires, the message goes to the schedule\'s own topic and the schedule shows that it switched. Use schedule_id to update, pause, resume, delete or run-now; omit it to create. Days are 0=Sunday through 6=Saturday, time is local HH:MM, timeZone is an IANA zone. Missing DST times skip that date; repeated times fire at the first occurrence. Missed runs catch up once. Fires send visible scheduled messages to the current queen through the human-input path. Paused routines can run now without resuming.',
  inputSchema: ({ z, strictObject }) => ({
    schedule_id: z.string().max(100).optional(),
    action: z.enum(['create', 'update', 'pause', 'resume', 'delete', 'run-now']).optional(),
    schedule: strictObject({ name: z.string().max(200).optional(), days: z.array(z.number().int().min(0).max(6)).max(7).optional(), time: z.string().max(5).optional(), timeZone: z.string().max(100).optional(), message: z.string().max(19780).optional(), enabled: z.boolean().optional(), thread_id: z.string().max(80).nullable().optional().describe('Existing topic (thr_…) to post into; null or empty for the schedule\'s own topic. Omit to keep the current destination.') }).optional(),
  }),
}, ({ rt, host, actor, args }) => setRoutine(rt, host, actor, args));

export const readyTool = hiveTool({
  name: 'hive_ready',
  description: 'List work in your hive that is ready to claim: open, unclaimed, with no open children and no unfinished blocking prerequisites.',
  inputSchema: ({ z, beadId }) => ({
    under_bead_id: beadId.optional().describe('Limit to this cell\'s subtree, e.g. a cluster.'),
    limit: z.number().int().min(1).max(100).optional(),
  }),
}, ({ rt, actor, args }) => ops.readyBeads(rt, actor, args));

export const createBeadsTool = hiveTool({
  name: 'hive_create_beads',
  description: 'Create one or more cells (work items, clusters, investigations, decisions...) in your hive in one atomic step, with optional links. Give new cells a ref so later entries in the same call can use it as parent or link end. New scoped work waits at least two minutes and until a later pickup pass before default launch: include prerequisites and children in this same batch, or set hold: true until setup is complete. Worker-created follow-ups are held for queen review. Every cell except a cluster must sit inside a cluster (kind workstream); only clusters may sit directly under the hive goal. A cell outside every cluster is refused with a list of candidate clusters, open and closed. Filing under a closed cluster reopens it and is reserved to the queen and human. Links say what depends on what; they are not created by position in the view. The result lists each new cell with its enclosing cluster id and title: check it is the cluster you meant.',
  inputSchema: ({ z, strictObject }) => ({
    beads: z.array(strictObject({
      ref: z.string().max(40).optional().describe('Temporary name for this call, e.g. "api".'),
      parent: z.string().max(80).optional().describe('Parent cell id or a ref from this call: a cluster or a cell inside one, unless this cell is itself a cluster. If a worker omits it, the cell goes in the cluster around that worker’s own claimed or bound cell; otherwise only a cluster may omit it (it goes under the hive goal).'),
      title: z.string().min(1).max(200).describe('Short, self-contained action or outcome in plain words, shown on the map. Put ticket or PR references after the meaningful words, or in goal/summary/evidence.'),
      kind: z.string().max(40).optional().describe('work (default), workstream (cluster), investigation, fix, review, decision, idea, external (outside prerequisite; never claimable work)...'),
      goal: z.string().max(20000).optional().describe('The outcome this cell is for.'),
      acceptance: z.string().max(20000).optional().describe('How anyone can tell it is achieved.'),
      summary: z.string().max(20000).optional().describe('Current understanding (Markdown).'),
      next_action: z.string().max(2000).optional(),
      watch_url: z.string().max(2000).optional().describe('External cells only: the github.com pull request or issue URL that meets this prerequisite. Hive checks it every few minutes and closes the cell when the pull request merges or the issue closes, then tells the queen and the holders of the cells waiting on it.'),
      hold: z.boolean().optional().describe('Create held while assembling its brief, children or prerequisites; the queen can unhold it when ready.'),
      status: z.enum(SETTABLE_STATUSES, { error: BLOCKED_STATUS_HELP }).optional().describe('open (default); deferred needs a blocks prerequisite in this call; proposed is an idea nobody plans to start yet: it needs no condition, is held from pickup and is never claimed, listed as ready or flagged by the watchdog.'),
    })).min(1).max(50),
    links: z.array(strictObject({
      dependent: z.string().max(80).describe('Cell id or ref that depends on `prerequisite`.'),
      prerequisite: z.string().max(80).describe('Cell id or ref it depends on.'),
      type: z.enum(LINK_TYPES).optional().describe('blocks (default) makes the dependent wait; related/tracks/... only associate.'),
    })).max(50).optional(),
  }),
}, ({ rt, actor, args }) => ops.createBeads(rt, actor, args));

const mergeWaitWake = (rt, host, actor, beadId) => notifyMergeWaitHandoff(rt, host, actor, beadId)
  .catch(err => rt.log?.(`hive: could not wake the queen about a merge-wait handoff on ${beadId}: ${err.message}`));

export const updateBeadTool = hiveTool({
  name: 'hive_update_bead',
  description: 'Update a cell in your hive: title, kind, goal, acceptance, summary (replace it, do not append a log), next action, waiting reason, watch URL (external cells), status (open, in_progress, deferred, proposed) or parent, and add or remove evidence. Omitted fields are unchanged; an empty string clears a text field. Deferred requires an open blocks prerequisite or resume_after_bead/resume_review_at; proposed needs neither. Use hive_finish_bead to close work.',
  inputSchema: ({ z, beadId, evidenceSchema }) => ({
    bead_id: beadId,
    title: z.string().max(200).optional().describe('Short, self-contained action or outcome in plain words. Clarify, never change scope.'),
    kind: z.string().max(40).optional(),
    goal: z.string().max(20000).optional(),
    acceptance: z.string().max(20000).optional(),
    summary: z.string().max(20000).optional(),
    next_action: z.string().max(2000).optional(),
    waiting_for: z.string().max(2000).optional().describe('What it is waiting on and why. Waiting is normal, not failure.'),
    watch_url: z.string().max(2000).optional().describe('External cells only: the github.com pull request or issue URL that meets this prerequisite. Hive closes the cell when the pull request merges or the issue closes and tells the queen and the holders of waiting cells. Empty string clears it.'),
    status: z.enum(SETTABLE_STATUSES, { error: BLOCKED_STATUS_HELP }).optional().describe('proposed marks an idea nobody plans to start yet: no resume condition, never picked up, claimed, listed as ready or flagged by the watchdog. Set "open" to promote it; Hive records the promotion as evidence.'),
    resume_review_at: z.string().max(40).optional().describe('With status "deferred": a review date (e.g. 2026-12-01) after which Hive raises the cell to the queen. Empty string clears it. Deferred requires a structured condition.'),
    resume_after_bead: z.string().max(80).optional().describe('With status "deferred": a prerequisite cell id; Hive raises this cell to the queen when it closes. Empty string clears it.'),
    parent_id: z.string().max(80).optional().describe('New parent cell id; empty string moves it under the hive goal, where only clusters may sit.'),
    expected_updated_at: z.string().max(80).optional().describe('Optional guard: the cell\'s updated_at as hive_context showed it. The update is refused if the cell has changed since. Omit to overwrite as before.'),
    add_evidence: z.array(evidenceSchema).max(20).optional(),
    remove_evidence_labels: z.array(z.string().max(200)).max(50).optional(),
    origin_thread_id: z.string().max(80).optional().describe('Queen, coordinator or claim holder: the conversation topic this work continues (thr_…), shown to its workers so their posts and requests pass it as thread_id. Empty string clears it. The topic may be anchored to another cell.'),
  }),
}, async ({ rt, host, actor, args }) => {
  const { origin_thread_id, ...rest } = args;
  const fields = Object.keys(rest).filter(k => !['bead_id', 'hive_id', 'cell_id'].includes(k) && rest[k] !== undefined);
  const updated = origin_thread_id === undefined || fields.length ? await ops.updateBead(rt, actor, rest) : null;
  if (rest.add_evidence?.some(e => e?.kind?.toLowerCase?.() === 'merge-wait')) await mergeWaitWake(rt, host, actor, args.bead_id);
  if (origin_thread_id === undefined) return updated;
  const origin = setOriginTopic(rt, actor, args.bead_id, origin_thread_id);
  return { ...(updated && typeof updated === 'object' ? updated : {}), origin_topic: origin };
});

export const linkBeadsTool = hiveTool({
  name: 'hive_link_beads',
  description: 'Add or remove typed links between cells, atomically. Linking cells in two different hives requires you to take part in both.',
  inputSchema: ({ z, strictObject, beadId }) => ({
    links: z.array(strictObject({
      dependent: beadId,
      prerequisite: beadId,
      type: z.enum(LINK_TYPES).optional(),
      remove: z.boolean().optional(),
    })).min(1).max(50),
  }),
}, ({ rt, actor, args }) => ops.linkBeads(rt, actor, args));

export const claimBeadTool = hiveTool({
  name: 'hive_claim_bead',
  description: 'Claim a cell for yourself (it becomes in_progress, assigned to your session) and bind your session to it. Refused if another session holds it. Claiming twice is harmless.',
  inputSchema: ({ beadId }) => ({ bead_id: beadId }),
}, ({ rt, actor, args }) => ops.claimBead(rt, actor, args));

export const releaseBeadTool = hiveTool({
  name: 'hive_release_bead',
  description: 'Release your claim on a cell, keeping its status unless you pass status. A queen or coordinator may release another session\'s claim with force: true and a reason, after checking with the holder; it never happens automatically.',
  inputSchema: ({ z, beadId }) => ({
    bead_id: beadId,
    reason: z.string().max(2000).optional(),
    force: z.boolean().optional(),
    status: z.enum(RELEASE_STATUSES, { error: BLOCKED_STATUS_HELP }).optional().describe('Status after release. Omit to keep the current status.'),
  }),
}, async ({ rt, host, actor, args }) => {
  const out = await ops.releaseBead(rt, actor, args);
  if (out?.released) await mergeWaitWake(rt, host, actor, out.bead_id);
  return out;
});

export const bindSessionTool = hiveTool({
  name: 'hive_bind_session',
  description: 'Associate a session with your hive, optionally with one cell and a role: work, review, helper (or the older worker, reviewer, investigator) or coordinator. Use it to join a session that was started some other way (plain spawn_session, adversarial-pr-review) to a cell so Hive tracks it. Joining as review needs a cell and records a review that session can give a verdict on (policy cannot be enforced; its actual agent is recorded). Bind yourself, or, as queen or coordinator, a session in this task or one you launched; the holder of a cell may also join review/helper sessions to it. The cell\'s holder cannot join itself as its reviewer. Only the queen can grant coordinator. unbind: true removes the association. Bindings record who worked on what; they do not complete anything.',
  inputSchema: ({ z, beadId }) => ({
    bead_id: beadId.optional(),
    session_id: z.string().max(128).optional().describe('Defaults to you.'),
    role: z.string().max(40).optional(),
    note: z.string().max(2000).optional(),
    unbind: z.boolean().optional(),
  }),
}, ({ rt, host, actor, args }) => ops.bindSession(rt, host, actor, args));

export const finishBeadTool = hiveTool({
  name: 'hive_finish_bead',
  description: 'Close a cell with an explicit outcome (done, dropped, superseded, duplicate), a summary of what was achieved or why it stopped, and evidence. Done requires evidence and refuses PR evidence without merge evidence or an observed merged/closed state. Only a queen/coordinator may bypass that evidence guard with a recorded override_reason. For outcome done, close only when the whole goal of the cell is done, not after one step of several; use dropped, superseded or duplicate to retire work that will not ship. Evidence records what happened; closing a cell does not claim a review took place unless your evidence says so. Refused while anything under it is still open; a heading with work under it is also refused while it waits on an open prerequisite, another session holds it, or a Hive write about any of it is unsettled.',
  inputSchema: ({ z, beadId, evidenceSchema }) => ({
    bead_id: beadId,
    outcome: z.enum(OUTCOMES),
    summary: z.string().min(1).max(20000),
    evidence: z.array(evidenceSchema).max(20).optional(),
    override_reason: z.string().trim().min(1).max(2000).optional().describe('Queen/coordinator only: explicit reason to bypass the done evidence guard; recorded on the cell.'),
  }),
}, async ({ rt, host, actor, args }) => {
  const out = await ops.finishBead(rt, actor, args);
  queueCloseouts(rt, host, actor.cell.id, [out.bead_id]);
  return out;
});

export const closeoutTool = hiveTool({
  name: 'hive_closeout_session',
  description: 'Queen only: resolve the closeout of a session whose cells have closed (hive_context attention.closeouts). archive (the default) re-checks that the session is not bound to open work, holding a claim, owing a review, awaiting a request answer or its delivery, holding an unacknowledged CI wait, starting, working, waiting on a prompt or running a background shell. While it archives, the session cannot be bound or claim work. It then archives the session without its children and ends its bindings; a refusal from core leaves the closeout and bindings in place. An archived session can be restored while its working folder survives. keep is only for a genuine open obligation, such as owed follow-up work or a live environment, and needs a reason and a review_at date; the closeout is raised again on that date. Never closes or accepts work.',
  inputSchema: ({ z }) => ({
    session_id: z.string().min(1).max(128),
    decision: z.enum(['archive', 'keep']).optional().describe('Defaults to archive.'),
    reason: z.string().max(2000).optional().describe('Required for keep: the open obligation. Optional note for archive.'),
    review_at: z.string().max(40).optional().describe('Required for keep: when to raise it again, e.g. 2026-12-31, within 90 days.'),
  }),
}, ({ rt, host, actor, args }) => resolveCloseout(rt, host, actor, args));


export const publishTool = hiveTool({
  name: 'hive_publish',
  description: 'Returns a relative hash link to the posted message. Pass session_id (and optionally session_label) when the human should act in a specific board session. Publish a deliberate message to the human in your hive\'s conversation: an informational answer, trade-off, concern or result the human asked about or needs, a significant change of approach, scope or timing, or a material blocker, each in the topic of its subject. It is shown as coming from your session. If any part of an answer asks the human to decide, approve or act, send the whole answer as one hive_request_input with reply_to, findings in its body and choices in options. Ask one decision per question: put up to 4 independent decisions in questions, and ask a decision that depends on another\'s answer in a later request. A hive_publish never ends with a question or a “needs from you” ask. Keep follow-up decisions in the existing request’s thread_id. When nothing is being asked, answer here with reply_to set to its id, or list the human messages this answers in answers: text in your terminal is not shown in Hive. Every human message waits for a visible answer from the queen; only such an answer settles it, and it also acknowledges receipt. The human marks queen messages read, reacts to them or replies; that arrives as state in hive_context, not as messages. Inform the human even when they need not act. Leave routine bookkeeping, unchanged status and worker chatter on the cells, and do not post timed status updates. One message covers one subject. Every message names its destination: reply_to answers a message and joins its topic, thread_id continues a topic (even one anchored to another cell), and new_topic {title, reason} starts a topic only for an independent subject. A post without a destination is refused with candidate topics; Hive never picks one for you.',
  inputSchema: ({ z, strictObject, fileAttachments, beadId, sessionLinkArgs }) => ({
    ...sessionLinkArgs,
    text: z.string().min(1).max(20000).describe('Markdown. Self-contained: enough context to respond without opening a terminal.'),
    bead_id: beadId.optional().describe('The cell this is about, if any. It does not choose the topic; a new topic is anchored to it.'),
    reply_to: z.string().max(80).optional().describe('Message id you are replying to. The message joins its topic.'),
    thread_id: z.string().max(80).optional().describe('Topic to post into, from hive_context threads or origin_topic. Not needed with reply_to.'),
    new_topic: strictObject({ title: z.string().min(1).max(120), reason: z.string().min(1).max(500).describe('Why this subject needs its own topic rather than an existing one.'), distinct_from: z.union([z.string().max(80), z.array(z.string().max(80)).min(1).max(8)]).optional().describe('Only after Hive refused this title as a near-duplicate: every thread_id the refusal listed (at most eight). Say how this subject differs in reason.') }).optional().describe('Start a topic for an independent subject. Not with reply_to or thread_id. Hive refuses a title that closely matches an open topic for the same cell, its ancestors or its cluster, naming the match; continue it with thread_id instead.'),
    thread_title: z.string().min(1).max(120).optional().describe('Deprecated: use new_topic. Without a reason it counts as a missing destination.'),
    attachments: fileAttachments.describe('Queen only. Files saved in attachments_inbox from hive_context: PNG, JPEG, GIF or WebP images (each at most 5 MB), HEIC/HEIF photos (each at most 15 MB; converted to JPEG, which must fit 5 MB), or .txt, .md, .log, .csv, .json, .jsonl or .pdf files (each at most 10 MB). Up to 4, at most 20 MB together. Bare names only, never paths. Content must match the extension: PDF signature, UTF-8 text, JSON that parses; JSONL lines that do not parse are kept with a warning. The inbox belongs to your session in this hive; only files staged there can be attached. Other sessions may use the same filenames independently.'),
    answers: z.array(z.string().min(1).max(80)).max(20).optional().describe('Queen only. Ids of human messages in the destination topic that this message also answers, besides reply_to. Needs reply_to or thread_id; ids in other topics are refused, so answer those in their own topic.'),
  }),
}, ({ rt, host, actor, args }) => publish(rt, actor, args, host));

export const updateThreadTool = hiveTool({
  name: 'hive_update_thread',
  description: 'Rename a conversation topic, or correct a mistaken anchor (bead_id) so it shows when the human selects the item it was always about. Do not repurpose a topic whose subject has drifted: start a linked new topic for the new subject instead. A topic the human named keeps its name. The queen and coordinators may rename and re-anchor; only the queen can change a hive-wide topic or make one hive-wide (bead_id: ""), except that a coordinator may rename any topic still carrying Hive\'s automatic name. Any other session in the hive (worker, helper) may only change the title of a topic the human started that still carries Hive\'s automatic name (see hive_context retitle_backlog); names chosen by the human or an agent, and anchors, are refused. The rename is recorded as yours, so the topic leaves the retitle lists.',
  inputSchema: ({ z, beadId }) => ({
    thread_id: z.string().min(1).max(80),
    title: z.string().min(1).max(120).optional(),
    bead_id: z.union([beadId, z.literal('')]).optional().describe('The item the topic is about; "" makes it hive-wide.'),
  }),
}, ({ rt, actor, args }) => updateThread(rt, actor, args));

export const acknowledgeInputTool = hiveTool({
  name: 'hive_acknowledge_input',
  description: 'Queen only. Confirm receipt of human messages under unacknowledged_input or human answers under attention.missed_input, or settle a human answer under answers_awaiting_action once you have acted on it. For request answers pass request_id or request_message_id in message_ids; this records receipt by the current queen, including successor queens. Acknowledging a conversation message sends no reply; each still waits under awaiting_response until you answer it with hive_publish, or hive_request_input with reply_to.',
  inputSchema: ({ z }) => ({ message_ids: z.array(z.string().min(1).max(80)).min(1).max(100) }),
}, ({ rt, actor, args }) => acknowledgeInput(rt, actor, args));

export const reconcileOperationTool = hiveTool({
  name: 'hive_reconcile_operation',
  description: 'Queen or coordinator only. Settle one of your hive\'s unfinished operations (listed under attention.operations_to_reconcile in hive_context). Hive first reads the store and settles it itself when the requested final state is there. If it cannot confirm that, call again with a verdict and a note saying what you verified. It never repeats or forces a write, and hive setup operations stay with the human.',
  inputSchema: ({ z }) => ({
    op_id: z.string().min(1).max(80),
    verdict: z.enum(ops.VERDICTS).optional().describe('Only after verifying: applied (the requested state is there), not-applied (it did not happen and is not needed as recorded), superseded (later work replaced it).'),
    note: z.string().max(500).optional().describe('Required with a verdict: what you checked and found.'),
  }),
}, ({ rt, actor, args }) => ops.reconcileForAgent(rt, actor, args));

export const deleteBeadsTool = hiveTool({
  name: 'hive_delete_beads',
  description: 'Queen only. Permanently delete items from your hive that should not exist at all, such as mistakes or accidental copies. To stop, drop or replace real work, use hive_finish_bead instead: it keeps the record. Without execute this only previews: it lists the items and anything that stops the deletion. Name every item, including all children; nothing is deleted on its own. Refused for the hive goal, items in other hives, claimed items, unnamed children, links between a deleted item and one that stays, and items with unsettled operations. To delete, call again with the same bead_ids, execute: true and the preview\'s confirm_token.',
  inputSchema: ({ z, beadId }) => ({
    bead_ids: z.array(beadId).min(1).max(20),
    reason: z.string().min(1).max(2000).describe('Why these items should not exist. Kept with the operation record.'),
    execute: z.boolean().optional().describe('Only after a clean preview. Deleting cannot be undone from Hive.'),
    confirm_token: z.string().max(80).optional().describe('From the preview of exactly these items.'),
  }),
}, ({ rt, actor, args }) => ops.deleteBeads(rt, actor, args));



export const spawnWorkerTool = hiveTool({
  name: 'hive_spawn_worker',
  description: 'Launch a tracked session attached to a cell, with a role: work (default), review or helper. Work sessions in git repositories always use a worktree; omitted worktree defaults to { auto: true } and cannot opt out. Review/helper launches and non-git folders are unchanged. Codex sessions use the hive Codex approvals setting; Use my Codex config leaves core defaults unchanged and permits a launch override; codex_approval accepts on-request or never and is ignored for other agents. It cannot be supplied with reviewer_session_id. The queen/coordinator may launch all three roles. The session holding the cell\'s claim may launch review or helper sessions for that cell only (never another work session). Helpers require a live holder, bind to the cell, keep its capacity slot until they end even if the holder releases, and cannot claim cells, launch sessions or give review verdicts. work reserves the cell and global capacity and launches a worker already claimed and bound. review launches a reviewer bound to the cell on the hive review policy (cell.review_policy: a primary and a secondary config, chosen so the reviewer\'s provider differs from the builder\'s, else the primary with sameProvider noted); agent/model/effort are ignored for a holder, and the queen/coordinator may differ only with override_reason, which is recorded. For a retained reviewer, pass reviewer_session_id and a new commit after approved or changes_requested: opens a new round, preserves earlier receipts and mails that reviewer without launching a session. Omit reviewer_session_id to launch a new reviewer. Review sessions share the cell\'s capacity slot. The queen is told when a review session starts. An uncertain launch keeps its reservation; reconcile it instead of launching again. Launch independent advisor or investigation work on its own cell here; sessions started with spawn_session, spawn_workflow, schedule_session or update_schedule are untracked.',
  inputSchema: ({ z, workerArgs, reviewArgs }) => ({ ...workerArgs, ...reviewArgs, role: z.enum(['work', 'review', 'helper']).optional() }),
}, ({ rt, host, actor, args }) => {
  const { role = 'work', commit, override_reason, reviewer_session_id, pr_url, ...rest } = args;
  if (role !== 'review' && (commit !== undefined || override_reason !== undefined || reviewer_session_id !== undefined || pr_url !== undefined)) throw new ops.HiveError('commit, pr_url, override_reason and reviewer_session_id apply only to role review.');
  if (role === 'review') return requestReview(rt, host, actor, { ...rest, commit, override_reason, reviewer_session_id, pr_url });
  return spawnWorker(rt, host, actor, rest, { role: role === 'helper' ? 'investigator' : 'worker' });
});

export const reconcileWorkerTool = hiveTool({
  name: 'hive_reconcile_worker_launch',
  description: 'Queen/coordinator only. Confirm a reserved/uncertain worker launch from its live session and claim. To abandon one, verify no worker is starting, release any surviving claim, then pass abandon: true and a reason. Never launches again or takes a claim.',
  inputSchema: ({ z }) => ({ launch_id: z.string().min(1).max(80), abandon: z.boolean().optional(), reason: z.string().max(2000).optional() }),
}, ({ rt, host, actor, args }) => reconcileWorkerLaunch(rt, host, actor, args));

export const requestReviewTool = hiveTool({
  name: 'hive_request_review',
  description: 'Alias of hive_spawn_worker with role review, kept for existing callers. Launches a reviewer on this cell on the hive review policy; pass reviewer_session_id and a new commit after approved or changes_requested to reopen a round with its retained reviewer and notify it by mail without spawning. Earlier rounds and receipts remain intact; archived, foreign-cell and builder sessions are refused. With reviewer_session_id, agent/model/effort/override_reason/codex_approval are refused. See hive_spawn_worker. The claim holder or the queen/coordinator may call it; override_reason is required to depart from the policy.',
  inputSchema: ({ workerArgs, reviewArgs }) => ({ ...workerArgs, ...reviewArgs }),
}, ({ rt, host, actor, args }) => requestReview(rt, host, actor, args));

export const reviewVerdictTool = hiveTool({
  name: 'hive_review_verdict',
  description: 'Only the current bound reviewer may give a verdict on this work cell. Records evidence and ends the review wait without closing the work or changing the builder\'s claim. changes_requested returns findings to the builder. Retry only the same verdict if its receipt was interrupted. After changes_requested, the same reviewer may record a new round with a different `commit` (the reviewed SHA); earlier rounds stay in history. While round 2 or later is in review, commit is required and must match that round’s commit. The same commit cannot take a conflicting verdict. On a cell with several PRs each PR keeps its own latest verdict, and an approval is only compared with the head of the PR it names.',
  inputSchema: ({ z, beadId }) => ({ bead_id: beadId, verdict: z.enum(['approved', 'changes_requested']), summary: z.string().min(1).max(20000), commit: z.string().min(1).max(80).optional(), pr_url: z.string().min(1).max(2000).optional().describe('The PR this verdict is for, when the cell has several PRs. Omit to use the requested PR or infer it from the commit.') }),
}, ({ rt, host, actor, args }) => reviewVerdict(rt, host, actor, args));

export const cancelReviewTool = hiveTool({
  name: 'hive_cancel_review',
  description: 'Queen/coordinator only. Explicitly cancel the open review on this work cell with a reason. Clears the review wait without a verdict and fences its reviewer. Does not close work or change the builder\'s claim.',
  inputSchema: ({ z, beadId }) => ({ bead_id: beadId, reason: z.string().min(1).max(2000) }),
}, ({ rt, host, actor, args }) => cancelReview(rt, host, actor, args));


export const DEFAULT_REQUEST_DETAIL = 'full';

function requestTool(name, description, inputShape, run, { receipt = false } = {}) {
  const inputSchema = ({ host }) => {
    const context = schemaContext(host.schema.z);
    const shape = inputShape(context);
    return context.hiveInput(receipt ? { ...shape, response_detail: context.z.enum(['full', 'receipt']).optional().describe('receipt returns a compact write receipt: ids, link, state, audience, revision/routeRevision/contentRevision, delivery state, warnings and next_step. full (the current default) returns the whole request. Read the whole request later with hive_read_request.') } : shape);
  };
  return {
    name, description, inputSchema,
    async handler({ host, caller }, args = {}) {
      const parsed = inputSchema({ host }).safeParse(args);
      if (!parsed.success) return error(`Hive: invalid input: ${parsed.error.message}`);
      args = parsed.data;
      if (!resolveHiveId(args)) return error('Hive: hive_id and cell_id must agree.');
      const rt = host?.stores?.hive;
      if (!rt) return error('Hive is not active.');
      const detail = args.response_detail ?? DEFAULT_REQUEST_DETAIL;
      delete args.response_detail;
      try {
        const out = await run(rt, host, caller, args);
        return result(receipt && detail === 'receipt' ? requests.requestReceipt(rt, out, caller) : out);
      }
      catch (err) {
        if (KNOWN_CODES.has(err?.code)) return error(err.message);
        rt.log?.(`hive: ${name} failed: ${err?.message}`);
        return error('Hive could not confirm the request operation. Read hive_list_my_requests or hive_context before retrying.');
      }
    },
  };
}


const requestTools = [
  requestTool('hive_request_input', 'Ask for a decision or action inside your active Hive. Every request names its destination: reply_to when it answers a message (it joins that topic, and a queen request counts as an answer), thread_id to continue a topic, or new_topic {title, reason} for an independent subject. bead_id is the cell the request is about and may differ from the topic anchor, so a child cell can ask in its parent\'s topic; with thread_id alone the cell comes from the topic. A request without a destination is refused with candidate topics; Hive never picks one for you. Use your cell\'s origin_topic from hive_context when the request continues that subject. Pass session_id (and optionally session_label) when the human should act in a specific board session. Forwarding automatically links the requester too. Attach screenshots, logs, JSON or PDFs with attachments; files stay with the request when forwarded. Worker/reviewer/helper requests go to its queen, who answers or forwards the same request to the human with an optional plain-English title and body rewrite. Queens ask the human directly. Do not also call request_human_input. Outside Hive use that standard tool instead. Ask one decision per question. Offer 2-4 options where there is a choice, recommended first with (Recommended) in its label, and explain your recommendation in the body. Never pack several decisions into one body. To ask up to 4 independent decisions at once, pass questions: each has its own id, title, optional body and 2-6 options with exactly one (Recommended); the human answers them one at a time in a single card, may skip any, and you get every answer in one delivery. Bundle only questions whose answers do not depend on each other; a question that depends on another\'s answer waits for that answer and goes in a later request. Approvals take no questions. Caller identity comes from MCP, never arguments.', ({ z, strictObject, fileAttachments, cellIdArg, beadId, sessionLinkArgs, optionsSchema, questionsSchema }) => ({
    cell_id: cellIdArg,
    ...sessionLinkArgs,
    attachments: fileAttachments.describe('Files saved in attachments_inbox from hive_context: PNG, JPEG, GIF or WebP images (each at most 5 MB), HEIC/HEIF photos (each at most 15 MB; converted to JPEG, which must fit 5 MB), or .txt, .md, .log, .csv, .json, .jsonl or .pdf files (each at most 10 MB). Up to 4, at most 20 MB together. Bare names only, never paths. Content must match the extension: PDF signature, UTF-8 text, JSON that parses; JSONL lines that do not parse are kept with a warning. The inbox belongs to your session in this hive; only files staged there can be attached. Other sessions may use the same filenames independently. All requesters may attach; forwarding keeps the files. Dedupe updates retain files; use a new request to change them.'),
    title: z.string().min(1).max(200), body: z.string().min(1).max(20000),
    options: optionsSchema.optional(),
    questions: questionsSchema.optional().describe('2-4 independent questions answered in one stepped card. Each needs 2-6 options with exactly one (Recommended). Not with top-level options or kind approval. Use title for the whole request and body for shared context.'),
    allow_free_text: z.boolean().optional().describe('Compatibility parameter; ignored. Standalone text replies and optional notes are always allowed.'),
    kind: z.enum(['question', 'decision', 'approval', 'manual-action']).optional(),
    subject_pin: strictObject({ kind: z.enum(['pr', 'document']), url: z.string().min(1).max(2000).optional(), path: z.string().min(1).max(2000).optional(), revision: z.string().min(1).max(200) }).optional().describe('Optional exact subject for kind approval. PR: canonical GitHub url and full head SHA as revision. Document: url or path, and revision. Retained on the answer; changed versions warn the queen without adding approval gates. Pins cannot change in dedupe updates. Keep PRs linked for core observation; report document changes with hive_observe_request_subject.'),
    reply_to: z.string().max(80).optional().describe('Message id this request replies to. Pass when answering a human message. Conflicting thread_id is rejected.'),
    bead_id: beadId.optional().describe('Cell this request is about. It does not choose the topic.'), thread_id: z.string().max(80).optional().describe('Topic this request continues, from hive_context threads or origin_topic.'),
    new_topic: strictObject({ title: z.string().min(1).max(120), reason: z.string().min(1).max(500).describe('Why this subject needs its own topic rather than an existing one.'), distinct_from: z.union([z.string().max(80), z.array(z.string().max(80)).min(1).max(8)]).optional().describe('Only after Hive refused this title as a near-duplicate: every thread_id the refusal listed (at most eight). Say how this subject differs in reason.') }).optional().describe('Start a topic for an independent subject. Not with reply_to or thread_id. Hive refuses a title that closely matches an open topic for the same cell, its ancestors or its cluster, naming the match; continue it with thread_id instead.'),
    blocking: z.boolean().optional(),
    dedupe_key: z.string().max(120).optional(), expires_at: z.number().int().positive().optional().describe('Optional future Unix timestamp in milliseconds.'),
  }), requests.createRequest, { receipt: true }),
  requestTool('hive_observe_request_subject', 'Requester or current queen: report the current revision of a document pinned on a native approval request. Retains the original pin and answer; changed revisions show a warning and notify the queen. PR pins use shared core observations instead. This does not grant, revoke or require approval.', ({ z, requestIdArg }) => ({ request_id: requestIdArg, revision: z.string().min(1).max(200) }), requests.observeRequestSubject),
  requestTool('hive_list_my_requests', 'Recover your own native requests, audience, answers and delivery state. Remains available after leaving a hive. Human and queen answers are explicitly attributed. Does not read the Needs You extension.', ({ cellIdArg }) => ({ cell_id: cellIdArg }), (rt, host, caller, args) => ({ requests: requests.listMine(rt, host, caller, args.cell_id) })),
  requestTool('hive_read_request', 'Read one native request in full by id: title, body, options, questions, attachments, answer, resolution and delivery state. The requester can read its own request, including after leaving the hive; the current queen can read any request in its hive, including worker requests. Use it to recover a request after a receipt or compaction instead of a whole hive_context.', ({ requestIdArg }) => ({ request_id: requestIdArg }), requests.readRequest),
  requestTool('hive_withdraw_request', 'Withdraw only your own native request, including when an answer arrived in chat. Remains available after leaving a hive. Never withdraw a legacy ibx request here.', ({ z, requestIdArg }) => ({ request_id: requestIdArg, reason: z.string().max(2000).optional() }), requests.withdrawRequest),
  requestTool('hive_answer_request', 'Current queen only: answer a request still routed to you, within your own authority. It is attributed as a queen answer, never a human answer. Use current revisions from hive_context. For a request with questions, pass answers instead of option_id and text; omitted questions are delivered as skipped.', ({ z, strictObject, requestRevisionArgs }) => ({ ...requestRevisionArgs, option_id: z.string().max(32).optional().describe('Stable id from the current options.'), text: z.string().max(20000).optional().describe('Standalone answer or optional note with an option (up to 4000 characters for requests with options).'), answers: z.array(strictObject({ question_id: z.string().max(32), option_id: z.string().max(32).optional(), text: z.string().max(4000).optional() })).min(1).max(4).optional().describe('Requests with questions only: one entry per answered question, each with an option_id, text, or both.') }), requests.answerRequest, { receipt: true }),
  requestTool('hive_forward_request', 'Current queen only: forward your queued native request to the human or refresh a stale rewrite on an open forwarded request. Supply optional human-facing title and body to rewrite its main text in plain English; the original is preserved behind a disclosure. An optional recommendation is shown separately. Preserves options and answer routing to the requester. For a request with questions, rewrite each question\'s title and body with questions. Before the human has ever seen the request, thread_id or reply_to sets or corrects its public destination: only the request message moves, into a topic the human can see; queen-worker discussion keeps its visibility, the change is revision-guarded and recorded in destinationHistory. Do not create a second standard request.', ({ z, requestRevisionArgs, questionRewriteSchema }) => ({ ...requestRevisionArgs, title: z.string().min(1).max(200).optional(), body: z.string().min(1).max(20000).optional(), questions: questionRewriteSchema.optional().describe('Plain-English rewrites of individual questions by id: title, body or both. Options are kept.'), recommendation: z.string().max(4000).optional(), thread_id: z.string().max(80).optional().describe('Public topic the request belongs in. Only before first human exposure.'), reply_to: z.string().max(80).optional().describe('Public message the request answers; it joins that topic. Only before first human exposure.') }), requests.forwardRequest, { receipt: true }),
];
export const handoffQueenTool = hiveTool({
  name: 'hive_handoff_queen',
  description: 'Current queen only. Hand this hive to one successor queen launched by Hive (never with spawn_session). The successor is a top-level session in the hive\'s task with your summary and a mandatory hive_context first action. One handoff may be in flight at a time and it is fenced to your queen generation: if the queen changes meanwhile, the successor is refused before it acts. Existing workers keep their claims and reviews; claims you hold personally are not transferred. You lose queen authority once the successor is installed. The human can recover or replace the queen at any time.',
  inputSchema: ({ z }) => ({
    summary: z.string().min(1).max(20000).describe('What the successor must know: state of the work, open decisions, what you were about to do.'),
    cwd: z.string().max(2000).optional(),
    agent: z.string().max(80).optional(),
    model: z.string().max(200).optional(),
    effort: z.string().max(80).optional(),
  }),
}, ({ rt, host, actor, args }) => handoffQueen(rt, host, actor, args));

export const reportPrWaitTool = hiveTool({
  name: 'hive_report_pr_wait',
  description: 'Report a human PR wait (ready/cannot-fix/clear), or register a durable CI wait with state wait, purpose in reason, expected head, target, desired_outcome and deadline. Targets are checks, unique check name, mergeable, merge or post-merge. Post-merge polls base-branch runs/suites through GitHub, with optional exact workflow_name; other targets require a core-observed linked PR. Run/attempt/workflow identity selectors are unsupported. Read current state immediately; wake on terminal outcome and retain it until acknowledge with wait_id. retry-wake explicitly retries failed/uncertain delivery; cancel-wait cancels a pending wait. Never merges, deploys or closes work.',
  inputSchema: ({ z, beadId }) => ({
    bead_id: beadId,
    url: z.string().max(2000).optional(),
    head_sha: z.string().regex(/^[a-f0-9]{40}$/i).optional(),
    state: z.enum(['ready', 'cannot-fix', 'clear', 'wait', 'acknowledge', 'retry-wake', 'cancel-wait']),
    reason: z.string().max(500).optional(),
    target: z.enum(['checks', 'check', 'mergeable', 'merge', 'post-merge']).optional(),
    workflow_name: z.string().min(1).max(500).optional(),
    check_name: z.string().min(1).max(500).optional(),
    desired_outcome: z.enum(['success', 'completed']).optional(),
    deadline: z.string().max(80).optional(),
    wait_id: z.string().max(80).optional(),
  }),
}, ({ rt, host, actor, args }) => ['wait', 'acknowledge', 'retry-wake', 'cancel-wait'].includes(args.state)
  ? reportCiWait(rt, host, actor, args) : reportPrWait(rt, actor, args));

export const pickupTool = hiveTool({
  name: 'hive_set_pickup',
  description: 'Queen only: mark bounded work ready for one automatic worker launch. Pickup is default behavior; max claimed work controls concurrency. Eligible new scoped work inherits its nearest cluster worker profile and brief template; existing work remains held until opted in; explicit marks supply an override (agent, model, effort, cwd, optional worktree and intent). Profiles without worktree remain valid; launches in git repositories automatically get { auto: true } and cannot opt out. Supply hold: true or false on its own to hold/unhold work. Returns current pickup state, eligibility and every hold reason, including blocking session ids. Dependencies may still be pending. Rearming a consumed or held mark requires expected_token and a reason. Failed or uncertain starts never retry automatically.',
  inputSchema: ({ z, beadId }) => ({
    bead_id: beadId,
    ready: z.boolean().optional(),
    hold: z.boolean().optional(),
    profile: z.object({ agent: z.string().max(120), model: z.string().max(200), effort: z.string().max(120), cwd: z.string().max(2000), intent: z.string().max(12000).optional(), worktree: z.object({ auto: z.boolean().optional(), branch: z.string().max(2000).optional(), folderName: z.string().max(2000).optional(), base: z.string().max(2000).optional() }).strict().optional() }).strict().optional(),
    rearm: z.boolean().optional(),
    expected_token: z.string().max(80).optional(),
    reason: z.string().max(2000).optional(),
  }),
}, ({ rt, host, actor, args }) => setPickup(rt, host, actor, args));

export const workTools = [pickupTool,
  routineTool, ...requestTools, handoffQueenTool, reportPrWaitTool, spawnWorkerTool, reconcileWorkerTool, requestReviewTool, reviewVerdictTool, cancelReviewTool, contextTool, readyTool, createBeadsTool, updateBeadTool, linkBeadsTool, claimBeadTool, releaseBeadTool, bindSessionTool, finishBeadTool, closeoutTool, deleteBeadsTool, publishTool, acknowledgeInputTool, reconcileOperationTool, updateThreadTool];
