import { canonicalPrUrl } from '../public/pr-url.js';
import { descendantIds, sessionFromAssignee } from './bead-model.js';
import { availableSessionHref } from './session-links.js';
import { safeDeliver } from './sessions.js';
import { isCurrent } from './lifetime.js';

export function beadPrUrls(doc, bead) {
  const urls = new Set((bead.evidence || []).map(entry => canonicalPrUrl(entry.url)).filter(Boolean));
  for (const record of Object.values(doc.prLabels || {})) {
    const url = canonicalPrUrl(record?.url);
    if (url && record.associations?.some(a => a.beadId === bead.id)) urls.add(url);
  }
  return urls;
}

function earlierHolders(doc, cellId, beadId, holder) {
  const ids = new Set();
  for (const launch of Object.values(doc.workerLaunches || {})) {
    if (launch.cellId === cellId && launch.beadId === beadId && launch.role === 'worker' && launch.sessionId) ids.add(launch.sessionId);
  }
  for (const binding of doc.bindings?.[cellId] || []) {
    if (binding.beadId === beadId && binding.role === 'worker' && binding.sessionId) ids.add(binding.sessionId);
  }
  ids.delete(holder);
  return [...ids];
}

function linkedPrs(host, sid) {
  let links = [];
  try { links = host.links?.get?.(sid) || []; } catch { return new Map(); }
  return new Map(links.filter(link => link?.type === 'pr').map(link => [canonicalPrUrl(link.url), link.url]).filter(([url]) => url));
}

export function staleHandoverLinks(rt, host, graph = rt.snapshots?.graph) {
  const doc = rt.metadata.read();
  const out = [];
  if (!graph?.beads || typeof host?.links?.get !== 'function') return out;
  for (const cell of rt.metadata.cells()) {
    if (!cell?.enabled || cell.snapshot || !graph.beads[cell.rootBeadId]) continue;
    for (const id of descendantIds(graph.beads, cell.rootBeadId)) {
      const bead = graph.beads[id];
      const holder = bead?.status === 'in_progress' ? bead.ownerSessionId : null;
      const session = holder && host.sessions?.get?.(holder);
      if (!session || session.archived) continue;
      const urls = beadPrUrls(doc, bead);
      if (!urls.size) continue;
      const own = linkedPrs(host, holder);
      for (const from of earlierHolders(doc, cell.id, id, holder)) {
        const kept = new Set(Object.values(graph.beads)
          .filter(other => other.id !== id && other.status !== 'closed' && sessionFromAssignee(other.assignee) === from)
          .flatMap(other => [...beadPrUrls(doc, other)]));
        for (const [url, raw] of linkedPrs(host, from)) {
          if (urls.has(url)) out.push({ cellId: cell.id, beadId: id, holder, from, url: raw, attached: own.has(url), shared: kept.has(url) });
        }
      }
    }
  }
  return out;
}

const noticeKey = (kind, { cellId, beadId, holder, from, url }) => `${kind}:${JSON.stringify([cellId, beadId, holder, from, canonicalPrUrl(url)])}`;

function holderText(beadId, from, urls, host) {
  const href = availableSessionHref(host, from);
  return `[Hive] You now hold bead ${beadId}. Core sends PR alerts to the session a PR is linked to, and ${urls.length === 1 ? 'this PR is' : 'these PRs are'} still linked to earlier holder ${from}: ${urls.join(', ')}. Add ${urls.length === 1 ? 'it' : 'them'} to your own session: call get_links({ scope: "session" }), then set_links({ scope: "session", links: [...your existing links, ${urls.map(url => `{ type: "pr", url: "${url}" }`).join(', ')}] }). Once your link is in place, Hive asks ${from} to remove its link when it is live; Hive cannot remove it itself.${href ? ` [Open earlier holder](${href})` : ''}`;
}

function earlierText(beadId, holder, urls) {
  return `[Hive] Bead ${beadId} is now held by session ${holder}, which has linked ${urls.length === 1 ? 'its PR' : 'its PRs'}, so PR alerts for it should go there. Remove ${urls.length === 1 ? 'this PR link' : 'these PR links'} from your session with remove_links({ scope: "session", links: [${urls.map(url => `{ type: "pr", url: "${url}" }`).join(', ')}] }): ${urls.join(', ')}. Leave your other links alone.`;
}

function liveSession(host, sid) {
  const session = host.sessions?.get?.(sid);
  return Boolean(session && !session.archived && !session.dormant && session.status !== 'exited' && !session.exitOutput);
}

const pending = (sent, key) => !sent[key] || sent[key].state === 'failed';

function grouped(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

export async function syncHandoverLinks(rt, host, { deliver = (sid, body) => safeDeliver(host, sid, body, rt), now = Date.now } = {}) {
  if (typeof host?.deliver !== 'function') return;
  const sent = rt.metadata.read().handoverLinkNotices || {};
  const stale = staleHandoverLinks(rt, host);
  const attach = stale.filter(item => !item.attached && pending(sent, noticeKey('attach', item)));
  const cleanup = stale.filter(item => item.attached && !item.shared && liveSession(host, item.from) && pending(sent, noticeKey('cleanup', item)));
  const batches = [
    ...grouped(attach, item => JSON.stringify([item.cellId, item.beadId, item.holder, item.from])).map(items => ({ kind: 'attach', to: items[0].holder, items, text: urls => holderText(items[0].beadId, items[0].from, urls, host) })),
    ...grouped(cleanup, item => JSON.stringify([item.cellId, item.beadId, item.holder, item.from])).map(items => ({ kind: 'cleanup', to: items[0].from, items, text: urls => earlierText(items[0].beadId, items[0].holder, urls) })),
  ];
  for (const { kind, to, items, text } of batches) {
    if (!isCurrent(rt, host)) return;
    if (kind === 'cleanup' && !liveSession(host, to)) continue;
    const urls = items.map(item => item.url).sort();
    const at = now();
    rt.metadata.mutate(d => {
      d.handoverLinkNotices ||= {};
      for (const item of items) d.handoverLinkNotices[noticeKey(kind, item)] = { state: 'sending', at };
    });
    const result = await deliver(to, text(urls));
    if (!isCurrent(rt, host)) return;
    rt.metadata.mutate(d => {
      for (const item of items) Object.assign(d.handoverLinkNotices[noticeKey(kind, item)], result, { finishedAt: now() });
    });
  }
}
