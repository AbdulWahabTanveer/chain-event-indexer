# chain-event-indexer

[![ci](https://github.com/AbdulWahabTanveer/chain-event-indexer/actions/workflows/ci.yml/badge.svg)](https://github.com/AbdulWahabTanveer/chain-event-indexer/actions/workflows/ci.yml)

A backend that subscribes to contract events and adds up balances works on the first day. Then the node drops a socket, or a block gets reorged out, or the process dies between two inserts, and the database is quietly wrong from then on.

This one keeps Postgres equal to the contracts. The part to look at is [`test/property.test.ts`](test/property.test.ts): it makes up random histories of transfers, stakes, reorgs, crashes and bad RPC answers on a real Hardhat node, then compares the database with a full re-index and with what the contracts themselves return. [`docs/failures.md`](docs/failures.md) lists each way this goes wrong and the test that covers it.

It's a personal project. The token and the staking vault are made up, nothing is deployed, and the contracts haven't been audited.

## How a step works

```mermaid
flowchart LR
  N[RPC nodes] -->|head, headers, logs<br/>all from one node| I[Indexer.step]
  I -->|one transaction:<br/>events, balances, feed, cursor| P[(Postgres)]
  P --> A[REST + event stream]
```

Read everything first, write once. Below the finalized block it takes logs in wide ranges. Above it, it goes block by block and checks that each header points at the previous one. If our hash at a height no longer matches the node's, it walks back to the last block both agree on, removes what came after and sums the affected balances again.

The code is in [`src/indexer.ts`](src/indexer.ts) (what to read), [`src/store.ts`](src/store.ts) (what to write) and [`src/rpc.ts`](src/rpc.ts) (retries and failover). [`src/events.ts`](src/events.ts) is the only file that knows what the events mean.

## Try it

Node 24, no Docker. The local database is Postgres compiled to WebAssembly.

```bash
npm ci
cp .env.example .env
npm run local     # chain, database, traffic, and a 3 block reorg every 15 blocks
npm start         # in a second terminal
```

```bash
curl localhost:4100/v1/status
curl 'localhost:4100/v1/accounts/0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266?finality=finalized'
curl 'localhost:4100/v1/events?name=Staked&limit=5'
curl -N localhost:4100/v1/stream      # wait for a reorg and watch for "event: removed"
npm run cli -- reconcile              # asks the contracts for every balance we hold
npm run cli -- gaps                   # fetches the logs again and compares
```

Every read takes `finality=latest|confirmed|finalized`, balances included. `/readyz`, `/metrics`, a Grafana dashboard and alert rules in [`ops/`](ops), and a [runbook](docs/runbook.md) cover running it.

## Tests

`npm test` takes about a minute. With `TEST_DATABASE_URL` set, the same suite runs against a real Postgres server, and CI does both. The single-writer lock is only tested there, because the WebAssembly build has one session and can't conflict with itself.

## Limits

- It believes the node. If a provider leaves a log out of an otherwise valid answer, nothing notices until `gaps` runs against another provider or `reconcile` finds a wrong total. I'd run both on a schedule.
- Each stream client polls the database twice a second. Fine for dozens, not for thousands.
- Adding a contract to a live database means indexing it again from the start. It refuses to start rather than leave a hole.
- The API has no authentication and listens on localhost unless `HOST` says otherwise.

[Why it's built this way](docs/decisions.md). MIT licensed.
