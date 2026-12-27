# What goes wrong, and what happens here

"Naive listener" means the usual first version: `watchContractEvent`, an insert, and an `UPDATE balances SET amount = amount + x`.

| Failure | Naive listener | Here | Test |
|---|---|---|---|
| Process dies mid-batch | Event saved but balance not, or the cursor is ahead of the data | Events, balances and cursor are one transaction, so the step happened or it didn't | `crash.test.ts`: killed around each of 18 queries |
| `COMMIT` sent, connection lost before the reply | Retries and counts it twice | Next start reads the cursor, which already knows | `crash.test.ts`, the even kill points |
| Process down for an hour | Those events are gone | Continues from the cursor in ranges | `crash.test.ts`, whole service |
| Reorg | Dead events stay in the balance | Rolled back to the common block, balances summed again | `indexer.test.ts`: a reorg of several blocks |
| New fork is still shorter than the old one | Not seen until it overtakes | Compared at the highest block both have | a reorg to a shorter chain |
| Reorg while we're reading | Headers from one fork, logs from the other | Parent hashes checked, logs asked for by block hash | a reorg landing between any two requests |
| Same block leaves and comes back | Skipped as a duplicate, or counted twice | Rows are deleted on rollback, so it's new again | reorged out and back in |
| Node sends a log twice | Counted twice | Keyed by chain, block hash and log index. Only rows that went in touch balances | a node that sends every log twice |
| "Block range too large" | Backfill crashes or skips | Halves the range, remembers what worked, creeps back up | shrinks the range |
| Provider down | Silence | Backoff with jitter, next endpoint, back to the first one when it recovers | fails over |
| Endpoint for the wrong network | Indexes someone else's chain | Chain ID checked before anything else is read | never reads from an endpoint on another chain |
| Node behind the others | Looks like a reorg | Only a different hash at the same height is one. Shorter isn't | a node that is merely behind |
| Reorg below the finalized block | Never considered | Stops, goes unready, keeps serving, waits for a person | stops at a reorg deeper than finality |
| Two instances writing | Everything twice | Advisory lock on the connection that does the writing, plus a check that the cursor hasn't moved | only one writer (real Postgres only), a batch read before |
| Node leaves a log out | Wrong for ever | `gaps` names the log and `reconcile` the balance. If a balance would go negative, the commit is refused | a missed event |
| Client pages through events during a reorg | Skips or repeats some | The cursor names a block hash. If it's gone the client gets 409 | `api.test.ts`: a page cursor |
| Client loses the stream | Misses what happened meanwhile | Resumes from `Last-Event-ID`, removals included. 410 if that's too old | the stream reports removals |
| Writer dies, API lives | Lag reads zero because nobody updates it | `/readyz` and an alert watch the time since the last commit too | unready when behind |

The property test mixes most of these at random and checks after every step, not only at the end.
