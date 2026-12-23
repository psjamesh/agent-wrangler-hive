# Whole-hive organise over active cells

Status: the human has decided the six questions below. No code has changed.

Organise works on one cluster today. You pick a cluster, a background model proposes A (minimal change) and B (fresh regroup), and you compare them on the map and apply one. This note describes organise over a whole hive, looking only at active cells and covering every level of the hive.

## What the data says

The counts below come from a read-only export of one real Hive store, covering 8 live hives and 1,216 beads.

| | Largest hive | Next largest | The other 6 |
|---|---|---|---|
| Active work cells (not closed) | 12 (10 deferred or proposed, 2 open) | 3 | 0–1 each |
| Open clusters | 9 | 6 | 10 in total |
| Open clusters with no active work under them | 4 of 9 | 4 of 6 | 7 of 10 |
| Peak active cells in the hive's history (upper bound) | about 30 | about 11 | 1–37 |
| Closed cells | 239 | 45 | 4–506 |

The peak counts cells from when they were created until their last update, so it overstates. The largest hive has about 21 active items when its clusters are counted too, so input size is not a concern.

- **Organise already ignores closed work.** `reorgScope` gathers every cell that isn't closed, so the history never reaches the model.
- **Deferred and proposed cells make up most of the active work.** Counting only open and in-progress cells would leave 2 cells in the largest hive.
- **Empty clusters are normal.** Many are kept open on purpose, for recurring work such as weekly releases, so an empty cluster is not clutter.

## Decisions

**1. Active means everything not closed:** open, in-progress, deferred and proposed. "Awaiting review or merge" is metadata on open or in-progress cells, so those cells are included. Moving them is safe: apply checks that operations have settled, and it mails the holders of moved cells.

**2. A plan may:**
- move cells between clusters;
- rename clusters;
- merge one cluster into another;
- nest one cluster under another, for example making "Release preconditions" a sub-cluster of "Customer deployments";
- add new clusters, at any level.

A plan may suggest closing a cluster only when all of that cluster's active work is moving elsewhere, which is what a merge does. It never suggests closing a cluster because it is empty. Existing clusters that a plan doesn't mention stay exactly as they are. This reverses today's per-cluster rule that unlisted clusters are removed.

**3. Depth: all levels.** The plan covers every active cell and every open cluster in the hive, as a tree, and existing nesting is kept unless the plan changes it. See "How this fits with per-cluster organise" below.

**4. Closed history stays where it is.** Closed cells never move. A cluster closed by a merge keeps its closed cells inside it, which is what apply does today. Archiving stays a separate step (`public/archive-layout.js`).

**5. No lock on hand-made clusters.** They are treated like any other cluster. The human reviews the whole plan on the map before applying it.

**6. Review on the map preview, as today.** The view keeps Original, Minimal and Regroup, and the human applies a whole proposal or revises it with feedback. There is no tickable list. Today the preview marks a moved cell or cluster with a dashed rim and a new cluster with a solid rim. Removed clusters are drawn closed, or dropped if nothing is left in them. The new kinds of change show like this:

| Change | On the map | In the line under the map |
|---|---|---|
| Move | The cell sits in its new cluster with a dashed rim, as today. | "moves 4 cells" |
| Rename | The cluster shows its new title with a rename mark. Its label and tooltip say "was …". Today only the title changes, with no mark. | "renames X to Y" |
| Merge | The absorbed cluster's cells appear in the cluster they join, with dashed rims. The absorbed cluster is drawn closed, holding its closed history, or disappears if it has none. | "merges X into Y" |
| Nest | The nested cluster's hex sits inside its new parent's region with a dashed rim, and its cells move with it. | "nests X under Y" |
| New cluster | A ghost hex with a solid rim, at whatever level the plan puts it. | "adds cluster X under Y" |

The preview re-lays only the clusters that a proposal changes, plus their new parents. Today it re-lays all open work under the head, and across a whole hive that would make an unchanged map look different.

## How this fits with per-cluster organise

Today's plan has one level. It lists a cluster's direct sub-clusters and the cells in each. Kept nested clusters are flattened to direct sub-clusters, and existing clusters the plan doesn't list are removed: closed once no open work remains under them. Two of the decisions conflict with that:
- **Depth (Q3):** a whole-hive plan must keep nesting, not flatten it.
- **Closing (Q2):** a whole-hive plan must keep empty clusters it doesn't mention.

So whole-hive organise needs a tree-shaped plan. Each cluster entry gives an existing id or a new key, a title (a different title means a rename), a parent (the root, an existing cluster or a new key), and the cells it holds. A merge names its target. Validation rules:
- the tree has no cycles;
- every active cell sits in exactly one cluster;
- only clusters sit under the root;
- a cluster closes only by a merge that moves all of its active work away.

Per-cluster organise is the same engine with a smaller scope: one cluster's subtree instead of the root's. It makes sense to move it onto the tree-shaped plan once the whole-hive version works, so both share one rule set. Until then, per-cluster organise keeps its current behaviour (open question 1).

## Input size and cost

`proposalInput` caps each cell's goal and summary at 500 characters each. With title, parent and links added, an item comes to roughly 0.5–1.2 KB. Cluster goals are included so that the model can name and merge clusters sensibly.

| Case | Active items | Input, about | Tokens, about |
|---|---|---|---|
| Largest hive today | 12 cells and 9 clusters | 15–25 KB | 5–7k in, 2k out per proposal |
| Observed peak | about 30 cells and 10 clusters | 35–50 KB | 10–13k in |

The token figures are estimates. Either case fits in one model call per proposal, well inside the current 5-minute timeout and 2-attempt retry, and the cost of a round is small.

## What can be reused

- **Model choice and calling:** `pickProposalModel` and `generateProposals` (`server/reorganise-model.js`). The prompt and `proposalInput` need a hive-wide, tree-shaped version.
- **Session and request machinery:** rounds, feedback, cancelling, expiry and the system request (`server/reorganise.js`). Key the whole-hive session by the root id, and let `target()` accept the root for this mode only.
- **Apply:** `applyReorganisation` (`server/reorganise-apply.js`) already creates clusters, renames, reparents and closes in one Beads transaction, with these guards: scope fingerprint, not-starting, settled, journaling and holder mail. It needs:
  - reparenting a cluster under a parent other than the head;
  - creating new clusters in parent-before-child order, since a new cluster may sit under another new one;
  - a hive-wide scope and fingerprint that keeps nesting.
- **Map preview:** `previewBeads`, `placedByPreview`, `describeChanges` and the switcher (`public/reorganise-plan.js` and `public/reorganise-view.js`), with the new markers above.

## Build size

Large: about 1,000–1,300 lines including tests.

| Part | Lines, about |
|---|---|
| Tree-shaped plan: validation and turning it into changes (merge, nest, rename, create, keep by default) | 300 |
| Hive scope, fingerprint and prompt | 200 |
| Apply: nested creates, reparenting clusters, cycle checks | 120 |
| Map preview: rename, merge and nest marks; partial re-layout; change line | 200 |
| Routes, session keyed by the root, and tests | the rest |

Moving per-cluster organise onto the tree-shaped plan afterwards is a further 150–250 lines, mostly removing the flattening and the "unlisted means removed" rule, and updating their tests.

## Open questions

1. **Should per-cluster organise adopt the same rules?** Today it flattens nested clusters and closes clusters it doesn't list. That contradicts Q2 and Q3, so the same hive could be treated differently depending on where organise starts. Recommend yes, as a follow-up once whole-hive organise works.
2. **Which worker profile follows a nested cluster?** A cell takes its worker profile and auto-pickup setting from the nearest cluster above it that sets one. Nesting a cluster that has no profile of its own under one that has a profile changes how all its cells get picked up. Recommend that apply copies the old inherited profile onto the nested cluster, so nothing changes silently, and that the preview says so.
3. **What happens to things attached to a cluster closed by a merge?** Examples are topics anchored to it and pickup settings on it. Recommend moving topic anchors to the surviving cluster and listing anything that can't move in the preview before apply.
