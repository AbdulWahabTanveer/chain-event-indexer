# Runbook

Start here, it answers most of it:

```sql
SELECT head_number - indexed_number AS lag, now() - observed_at AS silent_for,
       now() - head_time AS head_age, indexed_number, finalized_number FROM sync_state;
SELECT * FROM rollbacks ORDER BY id DESC LIMIT 5;
```

Killing the process is always safe. `kill -9` too.

## Lag is growing

If `head_age` is also growing, the node is the one that's stuck. We can't see past it. Compare its head with a block explorer and put another endpoint first in `RPC_URLS`.

Otherwise look at `rpc attempt failed` in the logs and at the endpoint panel. Rate limits show up as many failures with some progress. A plan with a smaller range than it used to have shows up as `indexed` lines a few blocks apart: set `MAX_BLOCK_RANGE` to what the plan allows, so it stops asking for more.

If the RPC is healthy, look at the database: `SELECT * FROM pg_stat_activity WHERE state <> 'idle'`. A long transaction on `sync_state` blocks every step.

## Nothing is being written

`silent_for` is over a minute. Finalized reads are still correct while you look.

- `no usable rpc endpoint`: every node is failing. Add one that works and restart.
- `writer stopped`, repeating: the same step fails each time. That's a stuck cursor, see below.
- No writer log at all: an instance waits as standby because some session holds the lock.

```sql
SELECT a.pid, a.client_addr, a.state, a.backend_start
FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'advisory';
```

If that address is a machine that no longer exists, `SELECT pg_terminate_backend(pid)`. A standby takes over within three seconds.

## The cursor is stuck

The error names the cause.

`balances_amount_check` means an account would go below zero, so we missed something it received earlier. Find it with a different provider than the one that lost it:

```bash
npm run cli -- gaps --rpc https://other-provider.example
```

Stop every instance, go back to just before the first `missing` block, and start again. It re-reads everything from there.

```bash
npm run cli -- rewind --to 1233
npm start
npm run cli -- reconcile
```

`gaps` stops at the finalized block by default. If it finds nothing, add `--to` with `indexed_number`.

`this database was built from` means an address or `START_BLOCK` changed in the config. Use a new database.

## A reorg deeper than finality

The log says `was final here and the node now has a different chain below it`. The API still answers and `/readyz` is red.

Ask a second provider for the hash of block `finalized_number` before doing anything. If it matches ours, the first node is on a bad fork: take it out of `RPC_URLS` and restart. Nothing else is needed.

If the second provider disagrees with us too, the chain really did replace finalized blocks. Anything that acted on `finality=finalized` may have to be undone, so tell those people first. Then list what changed:

```bash
npm run cli -- gaps
```

The `extra` lines are events that no longer exist, each starting with its block number. Stop every instance and `rewind --to` the block before the lowest one, missing or extra, then start. Stream clients receive a `removed` for each dropped event.
