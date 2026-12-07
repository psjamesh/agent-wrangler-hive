# Thread drift diagnostics

The watchdog reports thread drift privately to the queen in its digest. These reports are warnings only. Hive moves nothing, refuses nothing new and posts nothing in the conversation because of them. Each event is recorded when the write happens and delivered once. After delivery its flag is removed, so queen handoffs do not replay old drift. A digest shows at most ten items; drift items beyond that stay pending in `hive_context` and follow in the next digest. An undelivered event expires after a day, and recorded events are kept for seven days.

| Kind | When it is recorded |
| --- | --- |
| `missing_destination` | Legacy only. Hive now refuses a post or request without a destination, so no new events are recorded; earlier ones are still delivered until they expire. |
| `cross_topic_answers` | The queen tried to mark human messages in another topic as answered, and Hive refused. |
| `topic_beside_unanswered` | A session opened a topic for a cell while a human message about the same cell waits in another topic. It is dropped before delivery if those messages have since been answered. |
| `request_topic_completed_elsewhere` | Hive opened a request topic implicitly for a cell, the request was settled, and the cell then closed with its latest session message in another topic. |
| `repeated_report` | The same session posted almost the same text again (word-set similarity of at least 0.9, with at least 8 distinct words) in the same topic or about the same cell within a day, and the human posted nothing in that topic in between. |

Every digest line includes its thread ids. Drift reasons hold only ids, never titles or message text. The board projection omits drift flags, and `hive_context` shows them only to the queen, because a request topic may still be private.

The digest tells the queen not to post it or summarise it in the conversation. Recovered, resolved or unchanged items need no message. The queen posts only when the human must decide or act, or a material impact changed, and then in that subject's own thread.

## False positives and gaps

- Cells match exactly: by the message's cell, its topic's anchor or the cell's originating topic. Ancestry is not used, so a question about a cluster does not match work on its child cells. This keeps false positives low, but it misses drift onto unrelated cells.
- `topic_beside_unanswered` also fires for an explicit `new_topic`, marked as explicit, because an independent subject can still sit beside a related unanswered question. The queen decides.
- `request_topic_completed_elsewhere` needs the cell to close within a day of detection. Request topics started with an explicit `new_topic`, and requests the queen moved, are excluded. A request already pruned from history counts as settled.
- It matches the completing message by its own cell only. A completion posted about the parent cluster, or that names the cell only in its text, is missed.
- `repeated_report` compares word sets. A long status message that changes only one or two words can match. Short messages and messages that differ in names or numbers across many words do not. It covers session posts, not the watchdog's own digests, which are already sent once per flag.
- Only new writes are checked. History is not backfilled. Refused posts without a destination, and refused near-duplicate new topics, are not recorded.
- Only the queen can trigger `cross_topic_answers`, so it repeats an error she has already seen. A refused cross-topic post still writes nothing to the conversation; it records only this drift note. Other refusals leave metadata untouched.
