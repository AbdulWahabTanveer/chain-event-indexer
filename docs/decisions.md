# Decisions

## The connection that holds the lock does the writing

One writer at a time, through a Postgres advisory lock. The usual setup takes the lock on one connection and writes through a pool. If the lock's connection drops, a second instance takes over while the first one still has a pooled transaction open. Here they're the same session, so losing the lock and losing the transaction are the same event.

The cost is that all writes are serial, and that it can't go through PgBouncer in transaction mode, where a session isn't yours to keep. If a server vanishes without closing its socket, takeover also waits for Postgres to notice, so set `tcp_keepalives_idle` to something short. A lease row with an expiry would avoid both, but then every write needs a fencing token and clocks start to matter.

## Every balance is a sum of rows I kept

`balance_changes` has one row per account an event touched, and `balances` is the running sum. It roughly triples the rows per transfer. In return a rollback can add up what's left instead of trusting its own arithmetic in reverse, and a balance at any older block is today's figure minus the later rows, which is how `finality=finalized` works for balances and not only for events.

Summing again gets slow for an account with millions of changes, a DEX pool for example. There I'd subtract the removed rows, which is one query to change, and let `reconcile` watch for drift.

`unlockAt` isn't a sum, the last request wins. It's read from the newest surviving event, so a reorg can't leave it stale.

## Nothing below the finalized block is ever rolled back

Someone may have shipped goods on a `finalized` answer. If the node disagrees below that line, either the node is wrong or the chain had an incident, and I don't want a program picking. It stops and the [runbook](runbook.md#a-reorg-deeper-than-finality) takes over.

By default the node's `finalized` tag decides. `FINALITY_DEPTH` is for chains without a useful one, and for Hardhat, which calls its latest block final.

## Polling, with the socket as a doorbell

`WS_URL` is optional and only wakes the loop early. Subscriptions have no replay: whatever arrives while the socket is down is lost, so there has to be a polling path that catches up anyway. Given that, a second path that also carries data is one more thing to get wrong. It costs up to `POLL_MS` of delay without a socket.

## The stream reads a table

Each event added or removed also goes into `feed`, in the same transaction. With one writer the sequence numbers become visible in order, so "everything after N" is safe to resume from. With several writers it wouldn't be, because a lower number can commit later. `NOTIFY` would be faster, but it has no memory. I'd add it as a wake-up if half a second mattered.

## Using viem's range splitting

viem's `iterateLogs` halves a range the node refuses, so I use it and only keep the size between steps. It treats most errors as a reason to split, including some rate limits that arrive as `-32005`. That wastes a few small requests, and I prefer it to maintaining a list of every provider's wording.
