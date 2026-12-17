import { startCiWaits } from './ci-waits.js';
import { observeLinkWaits } from './link-waits.js';
import { createPickupDispatcher } from './pickup.js';
import { createWatchdog } from './watchdog.js';
import { workLimit, helperSlots, hiveWorkIds, eligibleWorkCell } from './admission.js';
import { OPEN_REVIEW_STATES } from './review-state.js';
import { reconcileRequests, notifyQueen, notifyResolution, notifyStoreReady, notifyStoreReadyAll, startRequestSubjects, reconcileRequestSubjects } from './requests.js';
import { reconcileInactiveBindings, trackingKey } from './tracking.js';
import { cleanupOrphanAttachments } from './attachments.js';
import { hivePaths } from './data-dir.js';
import { MetadataStore } from './metadata-store.js';
import { createBeadsAdapter, attentionAt } from './beads.js';
import { createSnapshotCache } from './snapshots.js';
import { projectForGraph, compactForBoard } from './projection.js';
import { reconcileColours } from './colours.js';
import { migrateRegions } from './region-migration.js';
import { recover, afterWrite } from './recovery.js';
import { threadAllCells, retitleLinkTopics } from './conversation.js';
import { reopenUnfinished } from './workstreams.js';
import { createPrLabelSweep } from './pr-label-discovery.js';
import { createApprovalFollow } from './approval-follow.js';
import { createKeepAwake, keepAwakeSettings } from './keep-awake.js';
import { createExternalWatch } from './external-watch.js';
import { reconcileReorganise } from './reorganise.js';

export const BD_PATH_SETTING = 'bdPath';
const KEEP_AWAKE_TICK_MS = 30000;
export const BD_WATCH_MS = 15000;
export const BD_RETRY_MS = 60000;
const STARTING_LAUNCH_STATES = new Set(['reserved', 'binding']);
const LAUNCH_WINDOW_MS = 10 * 60 * 1000;

// Everything Hive keeps for the life of the process, built by the store
// factory before any host façade exists. `attach(host)` happens on activate.
export class HiveRuntime {
  constructor({ settings = null, log = () => {}, env = process.env, keepAwake = {} } = {}) {
    this.paths = hivePaths(env);
    this.log = log;
    this.settings = settings;
    this.host = null;
    this.metadata = new MetadataStore({ file: this.paths.metadataFile, log });
    this.beads = createBeadsAdapter({
      workspaceDir: this.paths.beadsWorkspace,
      homeDir: this.paths.bdHome,
      scratchDir: this.paths.scratch,
      env,
      log,
      assertCurrent: () => this.metadata.lifetime.assertCurrent(),
      configuredPath: () => this.configuredPath(),
      onStateChange: (next, how) => this.backendChanged(next, how),
    });
    this._backendReady = false;
    this.snapshots = createSnapshotCache({
      beads: this.beads,
      isCurrent: () => this.metadata.lifetime.isCurrent(),
      onChange: () => {
        if (!this.metadata.lifetime.isCurrent()) return;
        this.migrateRegions();
        this.reconcileColours();
        try { observeLinkWaits(this); } catch (err) { this.log(`hive: could not observe dependency waits: ${err.message}`); }
        this.changed();
        if (this.host) reopenUnfinished(this);
      },
      log,
    });
    this.pendingParticipants = new Map();
    this._projection = { key: '', value: null };
    this.keepAwake = createKeepAwake({
      log,
      onChange: () => this.requestRebuild(),
      ...keepAwake,
    });
  }

  setting(key) {
    return this.host?.settings?.get?.(key) ?? this.settings?.get?.(key);
  }

  // Active work from live evidence only, in enabled hives, so an unreconciled
  // reservation, a missing or dormant session or a disabled hive never keeps
  // the Mac awake: claims, open reviews, launches and helpers whose session is
  // running, a launch still starting or a helper admission inside its start
  // window, and pending CI waits. A claimed launch counts only through its claim.
  activeWork(now = Date.now()) {
    const running = (sid) => {
      const session = sid ? this.host?.sessions?.get?.(sid) : null;
      return Boolean(session && !session.archived && !session.dormant && session.status !== 'exited');
    };
    const ids = new Set();
    let ciWaits = 0;
    try {
      const graph = this.snapshots.graph;
      const doc = this.metadata.read();
      const live = (beadId, cellId = null) => {
        const cell = eligibleWorkCell(this, graph, beadId);
        return Boolean(cell?.enabled && (!cellId || cell.id === cellId));
      };
      for (const id of hiveWorkIds(this, graph)) {
        const bead = graph.beads[id];
        if (bead.status === 'in_progress' && bead.assignee && running(bead.ownerSessionId) && live(id)) ids.add(id);
      }
      for (const review of Object.values(doc.reviews || {})) {
        if (OPEN_REVIEW_STATES.has(review.state) && running(review.reviewerSessionId) && live(review.workBeadId)) ids.add(review.workBeadId);
      }
      for (const launch of Object.values(doc.workerLaunches || {})) {
        if (!STARTING_LAUNCH_STATES.has(launch.state) || now - (launch.createdAt || 0) >= LAUNCH_WINDOW_MS || !live(launch.beadId, launch.cellId)) continue;
        if (!launch.sessionId || running(launch.sessionId)) ids.add(launch.beadId);
      }
      for (const admission of this.spawnAdmissions?.values?.() || []) {
        if (now - admission.at < LAUNCH_WINDOW_MS && live(admission.beadId, admission.cellId)) ids.add(admission.beadId);
      }
      for (const [cellId, list] of Object.entries(doc.bindings || {})) {
        for (const b of list) if (b.active && b.autoEnrolled && running(b.sessionId) && live(b.beadId, cellId)) ids.add(b.beadId);
      }
      ciWaits = Object.values(doc.ciWaits || {}).filter((w) => w?.state === 'pending' && !(w.deadline && w.deadline <= now) && doc.cells?.[w.cellId]?.enabled && !doc.cells[w.cellId].snapshot).length;
    } catch (err) {
      this.log(`hive: could not count active work: ${err.message}`);
    }
    return { active: ids.size > 0 || ciWaits > 0, work: ids.size, ciWaits };
  }

  evaluateKeepAwake() {
    if (!this.host || !this.metadata.lifetime.isCurrent()) {
      this.keepAwake.stop();
      return this.keepAwake.status;
    }
    return this.keepAwake.evaluate({ ...keepAwakeSettings((key) => this.setting(key)), ...this.activeWork() });
  }

  configuredPath() {
    const host = this.host;
    const raw = host?.settings?.get?.(BD_PATH_SETTING) ?? this.settings?.get?.(BD_PATH_SETTING);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  }

  // On start, once the store has been checked, Hive settles what it can of
  // any writes left unfinished last time.
  attach(host) {
    this.attaching = true;
    try {
      this.attachNow(host);
    } finally {
      this.attaching = false;
    }
  }

  attachNow(host) {
    this.metadata.lifetime.attach(this, host);
    this.watchdog = createWatchdog({ runtime: this, host });
    this.prLabels = createPrLabelSweep({ runtime: this, host });
    this.approvalFollow = createApprovalFollow({ runtime: this, host });
    this.externalWatch = createExternalWatch({ runtime: this, host });
    this.externalWatch.start();
    this.stopCiObservations = startCiWaits(this, host);
    this.attachmentRecovery = cleanupOrphanAttachments(this);
    try {
      threadAllCells(this);
    } catch (err) {
      this.log(`hive: could not give old messages topics: ${err.message}`);
    }
    try {
      retitleLinkTopics(this);
    } catch (err) {
      this.log(`hive: could not rename link-titled topics: ${err.message}`);
    }
    try { reconcileRequests(this, host, { startup: true }); } catch (err) { this.log(`hive: requests unavailable: ${err.message}`); }
    this.stopRequestSubjects = startRequestSubjects(this, host);
    this.keepAwakeTimer = setInterval(() => this.evaluateKeepAwake(), KEEP_AWAKE_TICK_MS);
    this.keepAwakeTimer.unref?.();
    this.evaluateKeepAwake();
    this.bdWatchTimer = setInterval(() => { this.watchBd().catch((err) => this.log(`hive: bd recheck failed: ${err.message}`)); }, BD_WATCH_MS);
    this.bdWatchTimer.unref?.();
    this.recheck()
      .then(() => (this.metadata.lifetime.isCurrent(host) ? recover(this, host) : null))
      .then((recovered) => {
        if (recovered !== true || !this.metadata.lifetime.isCurrent(host)) return;
        this.pickup ||= createPickupDispatcher({ runtime: this, host });
        this.pickup.schedule();
      })
      .catch((err) => this.log(`hive: initial check failed: ${err.message}`));
  }

  async recover() {
    if (this.metadata.available) {
      reconcileRequests(this, this.host);
      for (const r of Object.values(this.metadata.read().requests || {})) {
        await notifyQueen(this, this.host, r.id);
        await notifyResolution(this, this.host, r.id);
        await notifyStoreReady(this, this.host, r.id);
      }
      await reconcileRequestSubjects(this, this.host);
    }
    const recovered = await recover(this, this.host);
    if (recovered !== true || !this.metadata.lifetime.isCurrent()) return;
    this.pickup ||= createPickupDispatcher({ runtime: this, host: this.host });
    return this.pickup.run();
  }

  afterWrite(beadIds) {
    afterWrite(this, beadIds);
    this.pickup?.schedule();
  }

  detach() {
    this.pickup?.stop();
    try {
      this.metadata.flush();
    } catch (err) {
      this.log(`hive: could not save Hive metadata: ${err.message}`);
    }
    this.metadata.lifetime.stop();
    this.prLabels?.stop();
    this.approvalFollow?.stop();
    this.externalWatch?.stop();
    this.externalWatch = null;
    this.stopCiObservations?.();
    this.stopRequestSubjects?.();
    this.watchdog?.stop();
    clearInterval(this.keepAwakeTimer);
    this.keepAwakeTimer = null;
    clearInterval(this.bdWatchTimer);
    this.bdWatchTimer = null;
    this.keepAwake.dispose();
    this.host = null;
  }

  changed() {
    if (!this.metadata.lifetime.isCurrent()) return;
    this.evaluateKeepAwake();
    this.watchdog?.schedule();
    this.requestRebuild();
  }

  // Core activates extensions before it has declared its own rebuild, and
  // builds the board itself once boot finishes, so attach never asks for one.
  requestRebuild() {
    const host = this.host;
    if (this.attaching || !host?.rebuild || !this.metadata.lifetime.isCurrent()) return;
    Promise.resolve(host.rebuild()).catch((err) => this.log(`hive: rebuild failed: ${err.message}`));
  }

  // Gives new workstream regions their stored colour slot whenever the
  // bead graph changes. A failure only means fallback colours this time.
  reconcileColours() {
    try {
      reconcileColours(this.metadata, this.snapshots.current?.graph?.beads || {});
    } catch (err) {
      this.log(`hive: could not store workstream colours: ${err.message}`);
    }
  }

  backendChanged(next, { fromRefresh = false } = {}) {
    const wasReady = this._backendReady;
    this._backendReady = next.state === 'ready';
    this.changed();
    if (wasReady && !this._backendReady && !fromRefresh) this.snapshots?.invalidate();
    if (!wasReady && this._backendReady && this.host && this.metadata.available) {
      notifyStoreReadyAll(this, this.host).catch((err) => this.log(`hive: store-ready notices failed: ${err.message}`));
    }
  }

  async recheck() {
    this.metadata.lifetime.assertCurrent();
    await this.beads.probe();
    this.metadata.lifetime.assertCurrent();
    return this.snapshots.refresh();
  }

  // Notices bd being installed, removed, upgraded or reconfigured without a
  // Recheck. While ready and unchanged it only stats files; while not ready it
  // also probes again every BD_RETRY_MS, which catches a store fixed by hand.
  async watchBd(now = Date.now()) {
    if (!this.host || !this.metadata.lifetime.isCurrent() || this.beads.setupBusy || this.watchingBd) return false;
    const status = this.beads.status;
    // The board recomputes its rail badge only on a new graph, so one is sent
    // when a state's prompt falls due after a grace period.
    const prompt = attentionAt(status);
    if (prompt && prompt > status.since && now >= prompt && this.promptedAt !== prompt) {
      this.promptedAt = prompt;
      this.changed();
    }
    const due = this.beads.binaryChanged() || (status.state !== 'ready' && now - (status.checkedAt || 0) >= BD_RETRY_MS);
    if (!due) return false;
    this.watchingBd = true;
    try {
      const next = await this.beads.probe();
      if (!this.metadata.lifetime.isCurrent()) return true;
      if (next.state === 'ready') {
        await this.snapshots.refresh();
        this.pickup?.schedule();
      }
      return true;
    } finally {
      this.watchingBd = false;
    }
  }

  async initializeStore() {
    this.metadata.lifetime.assertCurrent();
    const out = await this.beads.initialize();
    this.metadata.lifetime.assertCurrent();
    await this.snapshots.refresh();
    return out;
  }

  async upgradeStore() {
    this.metadata.lifetime.assertCurrent();
    const out = await this.beads.upgradeStore();
    this.metadata.lifetime.assertCurrent();
    await this.snapshots.refresh();
    return out;
  }

  migrateRegions() {
    if (this.snapshots.hierarchyCurrent) migrateRegions(this.metadata, this.snapshots.graph.beads);
  }

  projection() {
    this.watchdog?.schedule();
    reconcileInactiveBindings(this, this.host);
    if (this.host && this.metadata.available) reconcileRequests(this, this.host);
    if (this.host && this.metadata.available) {
      try { reconcileReorganise(this, this.host); } catch (err) { this.log(`hive: reorganise reconcile failed: ${err.message}`); }
    }
    this.migrateRegions();
    const snap = this.snapshots.current;
    const key = `${snap.revision}:${this.metadata.version}:${this.beads.status.checkedAt}:${this.beads.status.state}:${trackingKey(this)}:${workLimit(this)}:${[...helperSlots(this).keys()].join(',')}`;
    if (this._projection.key !== key) {
      this._projection = { key, value: projectForGraph({ runtime: this, snapshot: snap }), board: null };
    }
    return this._projection.value;
  }

  // The shared board graph carries each hive's compact form; the open
  // hive's full conversation is read through cellDetail.
  boardProjection() {
    const full = this.projection();
    if (!this._projection.board) this._projection.board = compactForBoard(full);
    return this._projection.board.graph;
  }

  cellDetail(cellId) {
    if (!this._projection.board) this.boardProjection();
    return this._projection.board.details.get(cellId) || null;
  }
}
