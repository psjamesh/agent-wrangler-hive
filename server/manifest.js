import { runRoutines } from './routines.js';
import { onResume } from './worker-restores.js';
import { notifyReachableQueens } from './missed-input.js';
import { agentCatalogForGraph } from './agent-catalog.js';
import { codexPolicy } from './codex-policy.js';
import { beforeSpawn, spawned } from './spawn-hooks.js';
import { onArchive } from './archived-claims.js';
import { workerLaunchContext } from './workers.js';
import { WORK_LIMIT_SETTING } from './admission.js';
import { HiveRuntime, BD_PATH_SETTING } from './runtime.js';
import { KEEP_AWAKE_SETTING, KEEP_AWAKE_AC_SETTING } from './keep-awake.js';
import { setupHandlers, configHandlers } from './handlers.js';
import { workTools } from './tools.js';
import { participation } from './access.js';
import { handoverSources, onBeforeDispatch, prepareSession, queenLaunchContext } from './sessions.js';

export const HIVE_ID = 'hive';
export const SKILLS = ['hive-queen', 'hive-worker'];
const REFRESH_EVERY_MS = 60000;

function rolesFor(host, sessionId) {
  const rt = host?.stores?.hive;
  if (!rt) return [];
  return participation(rt, host, sessionId).map((p) => p.role);
}

// Role instructions only for sessions in an enabled cell; Hive's own skills
// only. Native requests steer participants to the Hive queue.
export function skillsFor({ sessionId, host }) {
  const roles = rolesFor(host, sessionId);
  if (!roles.length) return [];
  const keep = [];
  if (roles.includes('queen') || roles.includes('coordinator')) keep.push('hive-queen');
  if (roles.some((r) => r !== 'queen')) keep.push('hive-worker');
  return keep;
}

export function hideTool({ host, caller, tool }) {
  if (tool === 'request_human_input') return rolesFor(host, caller).length > 0 && !host.stores.hive.metadata.error;
  if (['hive_list_my_requests', 'hive_withdraw_request', 'hive_read_request'].includes(tool) && Object.values(host?.stores?.hive?.metadata.read().requests || {}).some(r => r.requesterSessionId === caller)) return false;
  if (typeof tool !== 'string' || !tool.startsWith('hive_')) return false;
  return rolesFor(host, caller).length === 0;
}

export function createManifest({ dir }) {
  return {
    id: HIVE_ID,
    dir,
    label: 'Hive',
    description: 'Opt tasks into Hives: a nominated queen and its workers keep a Beads work graph that the human can steer from a hexagonal view.',
    help: 'Adds a Hive view to the rail. Each opted-in task is a hive with a nominated queen; the hive\'s durable work lives in a private Beads store under the wrangler data directory, maintained through hive_* tools. Turning Hive off removes the view and tools; the store and Hive metadata are kept.',
    author: 'Agent Wrangler Hive contributors',
    defaultEnabled: false,
    engines: { wranglerApi: '^2.6.0' },
    boardApi: '^2.0.0',
    requires: ['schema:zod', 'tasks:read', 'tasks:write', 'sessions:read', 'mail:read', 'mail:send', 'sessions:spawn', 'sessions:archive', 'deliver', 'board:rebuild', 'links:read', 'events', 'agents:read', 'agents:headless'],
    settings: [{
      key: BD_PATH_SETTING,
      hidden: true,
      type: 'text',
      label: 'bd executable',
      help: 'Absolute path to the Beads bd binary. Leave empty to search the server PATH and common install locations.',
      placeholder: '/opt/homebrew/bin/bd',
      maxLength: 1024,
    }, {
      key: WORK_LIMIT_SETTING,
      hidden: true,
      type: 'number',
      label: 'Maximum active work items',
      placeholder: '8',
      help: 'Counts claimed cells, open reviews and launching workers across all hives. A review shares its work cell’s capacity. Default: 8. Set 0 for Unlimited. Lowering the limit keeps current work and prevents new claims until there is room.',
      min: 0,
      step: 1,
    }, {
      key: 'requestNotifications',
      hidden: true,
      type: 'toggle',
      label: 'Pop up when a Hive request needs you',
      help: 'Shows a card anywhere in Agent Wrangler when a queen forwards you a request or your answer could not be delivered. Requests always appear in the Hive conversation either way.',
    }, {
      key: KEEP_AWAKE_SETTING,
      hidden: true,
      type: 'toggle',
      label: 'Keep Mac awake while Hive work is active',
      help: 'Holds a macOS idle-sleep assertion (caffeinate -i) while any hive has a claimed worker, an open review or a pending CI wait, and releases it when Hive is idle. Default on. Does nothing on other platforms.',
    }, {
      key: KEEP_AWAKE_AC_SETTING,
      hidden: true,
      type: 'toggle',
      label: 'Only on AC power',
      help: 'Keeps the Mac awake only while it is on AC power. Default on.',
    }, {
      key: 'subClusterPatterns',
      hidden: true,
      type: 'toggle',
      label: 'Patterns on sub-clusters',
      help: 'Draws a faint pattern over sub-cluster cells. Default off: sub-clusters are told apart by a subtle colour shift.',
    }, {
      key: 'queenModels',
      hidden: true,
      type: 'text',
      label: 'Approved queen models',
      help: 'Model families queens should run, separated by commas. An entry matches any model id that contains its words, so new versions still match. Empty means opus, sol.',
      placeholder: 'opus, sol',
      maxLength: 512,
    }, {
      key: 'beeLevel',
      type: 'number',
      label: 'Number of bees',
      help: 'How many bees fly across the honeycomb, from 0 (None) through 2 (About right) to 4 (Frankly too many bees). Shown as a slider in Hive → Settings.',
      min: 0,
      max: 4,
      step: 1,
      hidden: true,
    }, {
      key: 'showBees',
      type: 'toggle',
      label: 'Show bees',
      help: 'Read by Hive 0.1.9 and earlier, and kept in step with Number of bees: off when it is None.',
      hidden: true,
    }],
    stores: { hive: ({ settings, log } = {}) => new HiveRuntime({ settings, log }) },
    activate({ host }) {
      host.stores.hive.attach(host);
    },
    deactivate({ host }) {
      host.stores.hive.detach();
    },
    handlers: [...setupHandlers, ...configHandlers],
    tools: [...workTools],
    skills: SKILLS,
    skillsFor,
    hideTool,
    codexPolicy,
    session: { onBeforeDispatch, onArchive, onResume },
    hooks: { 'session.beforeSpawn': beforeSpawn, 'session.spawned': spawned, 'session.prepare': prepareSession, 'session.launchContext': async (args) => (await workerLaunchContext(args)) ?? queenLaunchContext(args) },
    graph: ({ host }) => ({ hive: { ...host.stores.hive.boardProjection(), ...agentCatalogForGraph(host.stores.hive, host), handoverSources: handoverSources(host), keepAwake: host.stores.hive.evaluateKeepAwake?.() ?? null } }),
    sweeps: [{
      id: 'refresh',
      everyMs: REFRESH_EVERY_MS,
      run: async ({ host }) => {
        const rt = host.stores.hive;
        rt.snapshots.maybeRefresh();
        await rt.recover();
        await runRoutines(rt, host);
        await rt.watchdog?.run();
        await notifyReachableQueens(rt, host);
      },
    }, {
      id: 'pr-labels',
      everyMs: REFRESH_EVERY_MS,
      run: async ({ host }) => {
        await host.stores.hive.prLabels?.run();
        void host.stores.hive.approvalFollow?.run();
      },
    }],
    board: { client: 'public/client.js', styles: 'public/styles.css' },
  };
}
