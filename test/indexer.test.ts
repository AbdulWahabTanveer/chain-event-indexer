import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type pg from 'pg';
import { HttpRequestError, RpcRequestError, toHex } from 'viem';
import { DevChain } from '../dev/chain.ts';
import { findGaps, reconcile } from '../src/audit.ts';
import { createClient } from '../src/db.ts';
import { DeepReorgError, RpcUnavailableError } from '../src/rpc.ts';
import { Store } from '../src/store.ts';
import {
  assertInSync,
  assertMatchesChain,
  CHAIN_ID,
  contractsOf,
  databaseUrl,
  endpoint,
  FINALITY_DEPTH,
  freshDatabase,
  indexerFor,
  onRealPostgres,
  startTestDatabase,
} from './support/harness.ts';

let chain: DevChain;
let db: pg.Client;
let stopDatabase: () => Promise<void>;

before(async () => {
  stopDatabase = await startTestDatabase();
  chain = await DevChain.start();
});
after(async () => {
  await db?.end();
  await chain?.stop();
  await stopDatabase?.();
});
beforeEach(async () => {
  await db?.end();
  db = await freshDatabase();
  await chain.reset(1);
});

const count = async (sql: string) =>
  Number((await db.query<{ n: bigint }>(`SELECT count(*) AS n FROM ${sql}`)).rows[0]!.n);

test('backfills history, then follows the head', async () => {
  await chain.traffic(40);
  const { catchUp } = await indexerFor(db, chain);
  await catchUp();
  await assertInSync(db, chain);
  assert.ok((await count('events')) > 30);

  await chain.traffic(5);
  await catchUp();
  await assertInSync(db, chain);
});

test('a reorg of several blocks removes the dead events and keeps the live ones', async () => {
  await chain.traffic(30);
  const { catchUp } = await indexerFor(db, chain);
  await catchUp();
  const before = await db.query<{ block_hash: string }>('SELECT DISTINCT block_hash FROM events');

  await chain.reorg(6);
  await catchUp();

  await assertInSync(db, chain);
  const rollback = await db.query('SELECT reason, blocks_removed FROM rollbacks');
  assert.deepEqual(rollback.rows, [{ reason: 'reorg', blocks_removed: 6 }]);
  const now = await db.query<{ block_hash: string }>('SELECT DISTINCT block_hash FROM events');
  const survivors = new Set(now.rows.map((row) => row.block_hash));
  assert.ok(before.rows.some((row) => !survivors.has(row.block_hash)));
});

test('a reorg to a shorter chain is noticed before the new chain catches up', async () => {
  await chain.traffic(20);
  const { indexer, catchUp } = await indexerFor(db, chain);
  await catchUp();
  await chain.reorg(5, 2);
  assert.equal(await indexer.step(), true);
  await assertMatchesChain(db, chain);
  await catchUp();
  await assertInSync(db, chain);
});

test('a block that is reorged out and back in is counted once', async () => {
  await chain.traffic(20);
  const { store, catchUp } = await indexerFor(db, chain);
  await catchUp();
  const { indexedNumber, indexedHash } = await store.state();
  await store.rollback({ number: indexedNumber, hash: indexedHash }, indexedNumber - 4n, 'reorg');
  await assertMatchesChain(db, chain);
  await catchUp();
  await assertInSync(db, chain);
});

test('a node that sends every log twice changes nothing', async () => {
  await chain.traffic(30);
  const doubled = endpoint('doubled', async (method, _, forward) => {
    const result = await forward();
    return method === 'eth_getLogs' ? [...(result as unknown[]), ...(result as unknown[])] : result;
  });
  const { catchUp } = await indexerFor(db, chain, { endpoints: [doubled] });
  await catchUp();
  await assertInSync(db, chain);
});

test('shrinks the range when the node refuses it and remembers what worked', async () => {
  await chain.traffic(60);
  let refused = 0;
  let accepted = 0;
  const strict = endpoint('strict', async (method, params, forward) => {
    const [filter] = params as [{ fromBlock?: string; toBlock?: string }];
    if (method === 'eth_getLogs' && filter.fromBlock) {
      if (Number(filter.toBlock) - Number(filter.fromBlock) >= 6) {
        refused++;
        throw new RpcRequestError({ body: {}, url: 'x', error: { code: -32005, message: 'block range too large' } });
      }
      accepted++;
    }
    return forward();
  });
  const { catchUp } = await indexerFor(db, chain, { endpoints: [strict], config: { maxBlockRange: 1000n } });
  await catchUp();
  await assertInSync(db, chain);
  assert.ok(refused >= 3, 'expected 1000 to be halved several times');
  assert.ok(refused < accepted, `${refused} refusals for ${accepted} answers`);
});

test('fails over when the first endpoint dies, and goes back when it recovers', async () => {
  await chain.traffic(20);
  let down = false;
  const calls = { primary: 0, backup: 0 };
  const primary = endpoint('primary', (_, __, forward) => {
    calls.primary++;
    if (down) throw new HttpRequestError({ url: 'http://primary' });
    return forward();
  });
  const backup = endpoint('backup', (_, __, forward) => {
    calls.backup++;
    return forward();
  });
  const { catchUp } = await indexerFor(db, chain, {
    endpoints: [primary, backup],
    rpc: { backoffMs: 50, maxBackoffMs: 50 },
  });
  await catchUp();
  assert.equal(calls.backup, 0);

  down = true;
  await chain.traffic(3);
  await catchUp();
  assert.ok(calls.backup > 0);
  await assertInSync(db, chain);

  down = false;
  await new Promise((resolve) => setTimeout(resolve, 60));
  calls.backup = 0;
  await chain.traffic(3);
  await catchUp();
  assert.equal(calls.backup, 0);
  await assertInSync(db, chain);
});

test('gives up cleanly when every endpoint is down', async () => {
  await chain.traffic(10);
  const dead = endpoint('dead', () => Promise.reject(new HttpRequestError({ url: 'http://dead' })));
  const { indexer } = await indexerFor(db, chain, { endpoints: [dead] });
  await assert.rejects(indexer.step(), RpcUnavailableError);
  assert.equal(await count('events'), 0);
});

test('never reads from an endpoint on another chain', async () => {
  await chain.traffic(10);
  let reads = 0;
  const wrong = endpoint('wrong', async (method, _, forward) => {
    if (method === 'eth_chainId') return '0x1';
    reads++;
    return forward();
  });
  const { catchUp } = await indexerFor(db, chain, { endpoints: [wrong, endpoint('right')] });
  await catchUp();
  await assertInSync(db, chain);
  assert.equal(reads, 0);
});

test('a node that is merely behind does not cause a rollback', async () => {
  await chain.traffic(20);
  let lag = 0n;
  const slow = endpoint('slow', async (method, params, forward) => {
    if (method !== 'eth_getBlockByNumber' || params[0] !== 'latest') return forward();
    params[0] = toHex((await chain.head()) - lag);
    return forward();
  });
  const { indexer, catchUp } = await indexerFor(db, chain, { endpoints: [slow] });
  await catchUp();
  lag = 4n;
  await assert.rejects(indexer.step(), RpcUnavailableError);
  assert.equal(await count('rollbacks'), 0);
  await assertInSync(db, chain);
});

test('a reorg landing between any two requests of a step is never half written', async () => {
  // The ten requests: head, our last block, four new headers, then the logs of each.
  for (let landsAt = 1; landsAt <= 10; landsAt++) {
    await chain.reset(landsAt);
    await db.end();
    db = await freshDatabase();
    await chain.traffic(12);
    await (await indexerFor(db, chain)).catchUp();
    await chain.traffic(4);

    let requests = 0;
    let reorg: Promise<void> | undefined;
    const shifting = endpoint('shifting', async (method, _, forward) => {
      if (method !== 'eth_chainId' && ++requests === landsAt) reorg = chain.reorg(6);
      await reorg;
      return forward();
    });
    const { indexer, catchUp } = await indexerFor(db, chain, { endpoints: [shifting] });
    await indexer.step();
    const { rows } = await db.query(
      'SELECT b.number FROM blocks b JOIN blocks p ON p.number = b.number - 1 WHERE p.hash <> b.parent_hash',
    );
    assert.deepEqual(rows, [], `broken link after a reorg at request ${landsAt}`);
    await catchUp();
    assert.ok(requests >= landsAt);
    await assertInSync(db, chain);
  }
});

test('stops at a reorg deeper than finality, and rewind repairs it', async () => {
  await chain.traffic(30);
  const { store, indexer, catchUp } = await indexerFor(db, chain);
  await catchUp();
  await chain.reorg(Number(FINALITY_DEPTH) + 3);
  await assert.rejects(indexer.step(), DeepReorgError);
  assert.equal(await count('rollbacks'), 0);

  const { indexedNumber, indexedHash } = await store.state();
  const target = await store.nearestStoredBlock(indexedNumber - FINALITY_DEPTH - 3n);
  await store.rollback({ number: indexedNumber, hash: indexedHash }, target, 'rewind');
  await catchUp();
  await assertInSync(db, chain);
});

test('a missed event is caught by the audit, and by the database if it would go negative', async () => {
  await chain.traffic(30);
  let dropped: { blockHash: string } | undefined;
  const lossy = endpoint('lossy', async (method, _, forward) => {
    const result = await forward();
    if (method !== 'eth_getLogs' || dropped) return result;
    const logs = result as { address: string; blockHash: string }[];
    const index = logs.findIndex((log) => log.address === chain.vault);
    if (index >= 0) [dropped] = logs.splice(index, 1);
    return logs;
  });
  const { catchUp } = await indexerFor(db, chain, { endpoints: [lossy] });
  await catchUp().catch((error: Error) => assert.match(error.message, /balances_amount_check/));
  const { rows } = await db.query<{ indexed_number: bigint }>('SELECT indexed_number FROM sync_state');
  const at = rows[0]!.indexed_number;
  const gaps = await findGaps(db, chain.client, CHAIN_ID, chain, 0n, at);
  assert.equal(gaps.missing.length, 1);
  assert.match(gaps.missing[0]!, new RegExp(dropped!.blockHash));
  const audit = await reconcile(db, chain.client, CHAIN_ID, chain, at);
  assert.ok(audit.mismatches.length > 0);
});

test('a batch read before someone else moved the cursor is refused', async () => {
  await chain.traffic(10);
  const { store, catchUp } = await indexerFor(db, chain);
  await catchUp();
  const head = await chain.client.getBlock();
  const batch = { to: head, blocks: [], events: [], head, finalizedNumber: 0n };
  await assert.rejects(store.append({ ...batch, after: { number: 3n, hash: null } }), /cursor is at/);
  await assertInSync(db, chain);
});

test('refuses to reuse a database built from other contracts', async () => {
  const store = new Store(db, CHAIN_ID);
  await store.init(contractsOf(chain));
  await assert.rejects(store.init({ ...contractsOf(chain), token: chain.vault }), /built from/);
});

test(
  'only one writer at a time, and the lock goes when its session does',
  { skip: !onRealPostgres && 'PGlite has a single session, so locks never conflict' },
  async () => {
    const [first, second] = [createClient(databaseUrl), createClient(databaseUrl)];
    await Promise.all([first.connect(), second.connect()]);
    assert.equal(await new Store(first, CHAIN_ID).tryLock(), true);
    assert.equal(await new Store(second, CHAIN_ID).tryLock(), false);
    await first.end();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await new Store(second, CHAIN_ID).tryLock(), true);
    await second.end();
  },
);
