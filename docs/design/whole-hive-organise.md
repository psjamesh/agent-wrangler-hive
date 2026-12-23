# Whole-hive organise over active cells

Status: proposal for discussion. No code has changed.

Organise works on one cluster today. You pick a cluster, a background model proposes A (minimal change) and B (fresh regroup), and you compare them on the map and apply one. This note asks how to run organise over a whole hive while looking only at active cells, and whether that is worth building.

## What the data says

The counts below come from a read-only export of one real Hive store, covering 8 live hives and 1,216 beads.

| | Largest hive | Next largest | The other 6 |
|---|---|---|---|
| Active work cells (not closed) | 12 (10 deferred or proposed, 2 open) | 3 | 0–1 each |
| Top-level clusters holding that work | 2 of 5 | 2 of 4 | 0–1 |
| Open clusters with no active work under them | 4 of 9 | 4 of 6 | 7 of 10 in total |
| Peak active cells in the hive's history (upper bound) | about 30 | about 11 | 1–37 |
| Closed cells | 239 | 45 | 4–506 |

The peak counts cells from when they were created until their last update, so they overstate.

What follows from this:

- **Organise already ignores closed work.** `reorgScope` gathers every cell that isn't closed. "Active only" is therefore the existing behaviour, and the history size never reaches the model.
- **Deferred and proposed cells make up most of the active work.** If only open and in-progress cells counted, the largest hive would have 2 cells, and no hive would reach the current minimum of 6 needed to split.
- **Most of the clutter is empty clusters.** Across these hives, 15 of 25 open clusters hold no active work. Misplaced cells are a smaller problem. This fits the human's remark that A/B proposals look much like what they already have.

## Why the hive root can't simply be passed in as the cluster

- The root is refused in three places: `target()` in `server/reorganise.js`, `reorgScope` and `canReorganise`.
- Only clusters may sit directly under the hive goal, so a whole-hive plan can't leave cells "ungrouped".
- Plans are one level deep. Nested clusters that a plan keeps would be flattened to the top level, and clusters it doesn't list would be removed.
- The rules of at least 2 cells per sub-cluster, and "unlisted means removed", would close clusters that are deliberately empty or hold only 1 cell.
- A cell's worker profile comes from its cluster, so moving a cell between top-level clusters can change it. Apply already refuses such a move for a cell about to start (`requireNotStarting`).

## The six questions

**1. What counts as active?**
- (a) Open and in-progress only. This is too few to organise: 2 cells in the largest hive.
- (b) Everything not closed: open, in-progress, deferred and proposed. This matches `reorgScope`.
- (c) Option (b), but pin cells that have a live worker, review or PR, so they are shown but never moved.

*Recommend (b).* "Awaiting review or merge" isn't a status. It is Hive metadata on open or in-progress cells, so (b) already includes those cells. Moving them is safe: apply checks that operations have settled, and it mails the holders of any moved cell.

**2. What may a plan change?**
- (a) Move cells between existing clusters only.
- (b) Option (a), plus suggest closing clusters with no active work.
- (c) Full restructure: create, rename, merge and remove top-level clusters.

*Recommend (b), with one addition: a "new top-level cluster with these cells" suggestion, accepted as a single unit.* With moves and closes, each suggestion stands on its own, so the human can accept any subset (see Q6). Renames and merges make suggestions depend on each other and add little at this size. Leave them to the per-cluster organise and to the human.

**3. How deep may it go?**
- (a) Top level only. Cells may move to any existing open cluster, but new clusters are created only at the top.
- (b) Two levels, so the plan can also create sub-clusters.
- (c) Unlimited, like today's flattening.

*Recommend (a).* Existing nesting is never flattened, and no plan makes a hive deeper than it already is. Within a cluster, sub-clusters remain the job of the existing per-cluster organise.

**4. What happens to closed history?**
- (a) Keep it in place. A cluster is closed only when it holds no open work. Its closed cells stay inside it, which is what apply does today.
- (b) Also archive a cluster once it is closed.
- (c) Move closed cells so they follow their siblings.

*Recommend (a).* Closed cells never move and closed clusters are never reopened. Archiving remains its own existing step (`public/archive-layout.js`), which the human can take afterwards. Because Q2 has no renames, history never ends up under a new name.

**5. Can hand-made clusters be regrouped?**
- (a) Locked: no moves in or out.
- (b) Cells may move in and out, but the cluster is never closed or renamed automatically.
- (c) Treated like any other cluster.

*Recommend (c), on the condition that every change is ticked by the human (Q6).* `created_by` can't reliably detect a hand-made cluster. In this store, every open cluster in a live hive was created by an agent session, usually at the human's request. Per-suggestion acceptance gives the protection that (a) and (b) aim for. A per-cluster "keep" pin can come later if it is ever needed.

**6. How should a plan be reviewed?**
- (a) One whole-hive plan with A/B, using today's switcher.
- (b) One list of suggestions grouped by cluster. Each suggestion has a reason and a tick box, with an "Apply selected" button.
- (c) A separate list for each cluster, applied one cluster at a time.

*Recommend (b).* With moves and closes, any subset of suggestions is valid, and the A/B choice mostly comes down to accepting more suggestions or fewer. A single list at this size is quick to read, and the human can reject the obvious misses without throwing away the rest. Use the map preview for the ticked subset.

## Input size and cost

`proposalInput` caps each cell's goal and summary at 500 characters each. With title and links added, a cell comes to roughly 0.5–1.2 KB.

| Case | Active cells | Input, about | Tokens, about |
|---|---|---|---|
| Largest hive today | 12 cells and 9 clusters | 10–15 KB | 3–4k in, 1k out |
| Observed peak | about 30 | 30–40 KB | 8–10k in |

The token figures are estimates. Either case is one model call, well inside the current 5-minute timeout and the 2-attempt retry, and the cost of a round is small. Suggestions to close empty clusters need no model at all: they can be computed directly.

## What can be reused

- **Model choice and calling:** `pickProposalModel` and `generateProposals` from `server/reorganise-model.js`. A new prompt and a hive-wide `proposalInput` are needed: top-level clusters with their goals, plus the active cells with their current cluster.
- **Session and request machinery:** rounds, feedback, cancelling, expiry and the system request in `server/reorganise.js`. Key the whole-hive session by `rootBeadId` and let `target()` accept the root for this mode only.
- **Apply:** `applyReorganisation` in `server/reorganise-apply.js`. Its guards already work with a reparent-and-close change set and a hive-wide layout: scope fingerprint, not-starting, settled, journaling and holder mail. It needs a scope builder that works at hive level and doesn't flatten.
- **Map preview:** `previewBeads` and the switcher in `public/reorganise-view.js`, fed with the ticked subset.

## Build size

Medium: about 500–800 lines including tests.

| Part | Lines, about |
|---|---|
| Hive scope and fingerprint | 100 |
| Prompt and checks | 150 |
| Suggestion model and turning ticks into a plan | 150 |
| Suggestion list UI and preview | 200 |
| Routes and tests | the rest |

A smaller first step, about 150 lines, is "close empty clusters" suggestions with no model at all. Going by the counts above, that alone removes most of the visible clutter.
