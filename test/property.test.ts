import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as fc from 'fast-check';
import type pg from 'pg';
import { HttpRequestError, RpcRequestError } from 'viem';
import { DevChain } from '../dev/chain.ts';
import { RpcUnavailableError } from '../src/rpc.ts';
import {
  assertInSync,
  assertMatchesChain,
  endpoint,
  FINALITY_DEPTH,
  freshDatabase,
  indexerFor,
  startTestDatabase,
} from './support/harness.ts';

const RUNS = Number(process.env.PROPERTY_RUNS ?? 40);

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

const operation = fc.oneof(
  { weight: 3, arbitrary: fc.record({ do: fc.constant('mine' as const), blocks: fc.integer({ min: 1, max: 12 }) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant('reorg' as const),
      depth: fc.integer({ min: 1, max: Number(FINALITY_DEPTH) }),
      replacement: fc.integer({ min: 1, max: 10 }),
    }),
  },
  { weight: 5, arbitrary: fc.record({ do: fc.constant('step' as const), times: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('crash' as const), atQuery: fc.integer({ min: 1, max: 16 }) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      do: fc.constant('fault' as const),
      kind: fc.constantFrom('double' as const, 'refuse' as const, 'down' as const),
      calls: fc.integer({ min: 1, max: 25 }),
    }),
  },
);

class Crash extends Error {}

/** The database connection, except the nth query never happens. */
function crashing(real: pg.Client, atQuery: number): pg.Client {
  let queries = 0;
  const query = (...args: Parameters<typeof real.query>) => {
    if (++queries === atQuery) return Promise.reject(new Crash());
    return real.query(...args);
  };
  return { query } as unknown as pg.Client;
}

test(`any mix of traffic, reorgs, crashes and bad answers ends equal to a full re-index (${RUNS} runs)`, async (t) => {
  const seen = { reorgs: 0, crashes: 0, rollbacks: 0 };

  await fc.assert(
    fc.asyncProperty(
      fc.integer(),
      fc.array(operation, { minLength: 5, maxLength: 30, size: 'max' }),
      async (seed, operations) => {
        await db?.end();
        db = await freshDatabase();
        await chain.reset(seed);

        let faults: { kind: 'double' | 'refuse' | 'down'; calls: number } = { kind: 'double', calls: 0 };
        const node = endpoint('node', async (method, _, forward) => {
          if (faults.calls > 0 && method !== 'eth_chainId') {
            faults.calls--;
            if (faults.kind === 'down') throw new HttpRequestError({ url: 'http://node' });
            if (method === 'eth_getLogs') {
              if (faults.kind === 'refuse') {
                throw new RpcRequestError({ body: {}, url: 'x', error: { code: -32005, message: 'range too large' } });
              }
              const logs = (await forward()) as unknown[];
              return [...logs, ...logs];
            }
          }
          return forward();
        });

        let { indexer, catchUp } = await indexerFor(db, chain, { endpoints: [node] });
        const base = await chain.head();
        let highest = base;

        for (const op of operations) {
          const head = await chain.head();
          if (head > highest) highest = head;

          if (op.do === 'mine') await chain.traffic(op.blocks);
          if (op.do === 'fault') faults = { kind: op.kind, calls: op.calls };

          if (op.do === 'reorg') {
            // Never below what the indexer may already have called final. That case has its own test.
            const floor = highest - FINALITY_DEPTH > base ? highest - FINALITY_DEPTH : base;
            const depth = Math.min(op.depth, Number(head - floor));
            if (depth > 0) {
              await chain.reorg(depth, op.replacement);
              seen.reorgs++;
            }
          }

          if (op.do === 'step') {
            for (let i = 0; i < op.times; i++) {
              try {
                await indexer.step();
                await assertMatchesChain(db, chain);
              } catch (error) {
                if (!(error instanceof RpcUnavailableError)) throw error;
              }
            }
          }

          if (op.do === 'crash') {
            const doomed = await indexerFor(db, chain, { endpoints: [node], rpc: { attempts: 1 } });
            Object.assign(doomed.store, { db: crashing(db, op.atQuery) });
            await doomed.indexer.step().catch((error: unknown) => {
              if (error instanceof Crash) seen.crashes++;
              else if (!(error instanceof RpcUnavailableError)) throw error;
            });
            ({ indexer, catchUp } = await indexerFor(db, chain, { endpoints: [node] }));
          }
        }

        faults.calls = 0;
        // The chain may have ended shorter than what we indexed. Nothing can be concluded until it grows past.
        await chain.traffic(Math.max(1, Number(highest - (await chain.head())) + 1));
        await catchUp();
        await assertInSync(db, chain);
        seen.rollbacks += Number((await db.query<{ n: bigint }>('SELECT count(*) AS n FROM rollbacks')).rows[0]!.n);
      },
    ),
    { numRuns: RUNS },
  );

  t.diagnostic(JSON.stringify(seen));
  // A generator that stopped producing the interesting cases would pass just as green.
  assert.ok(seen.reorgs > RUNS && seen.crashes > RUNS / 4 && seen.rollbacks > RUNS / 4, JSON.stringify(seen));
});
