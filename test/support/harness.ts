import assert from 'node:assert/strict';
import type pg from 'pg';
import { createPublicClient, custom, http, parseAbiItem, zeroAddress, type PublicClient } from 'viem';
import { hardhat } from 'viem/chains';
import type { DevChain } from '../../dev/chain.ts';
import { CHAIN_URL } from '../../dev/chain-url.ts';
import { DATABASE_URL, startDatabase } from '../../dev/database.ts';
import { findGaps, reconcile } from '../../src/audit.ts';
import type { Config } from '../../src/config.ts';
import { createClient, migrate } from '../../src/db.ts';
import { Indexer, type IndexerConfig } from '../../src/indexer.ts';
import { Rpc, type Endpoint, type RpcOptions } from '../../src/rpc.ts';
import { Store } from '../../src/store.ts';

export const CHAIN_ID = hardhat.id;
export const FINALITY_DEPTH = 8n;

/** Set TEST_DATABASE_URL to run everything against a real server. The database is wiped. */
export const databaseUrl = process.env.TEST_DATABASE_URL ?? DATABASE_URL;
export const onRealPostgres = Boolean(process.env.TEST_DATABASE_URL);
export const startTestDatabase = async () => (onRealPostgres ? async () => {} : startDatabase());

export async function freshDatabase(): Promise<pg.Client> {
  const db = createClient(databaseUrl);
  await db.connect();
  await db.query('SET client_min_messages = warning');
  await db.query('DROP SCHEMA public CASCADE');
  await db.query('CREATE SCHEMA public');
  await migrate(db);
  return db;
}

export const quiet = { info() {}, warn() {}, error() {} };

export const contractsOf = (chain: DevChain) => ({ token: chain.token, vault: chain.vault, startBlock: 0n });

export function configFor(chain: DevChain): Config {
  return {
    ...contractsOf(chain),
    databaseUrl,
    chainId: CHAIN_ID,
    rpcUrls: [CHAIN_URL],
    wsUrl: undefined,
    host: '127.0.0.1',
    port: 4100,
    confirmations: 3n,
    finalityDepth: FINALITY_DEPTH,
    maxBlockRange: 7n,
    pollMs: 30,
    maxLagBlocks: 5n,
    maxSilenceMs: 60_000,
  };
}

type Forward = () => Promise<unknown>;
export type Fault = (method: string, params: unknown[], forward: Forward) => Promise<unknown>;

/** An endpoint that passes calls to the real node, except when `fault` decides otherwise. */
export function endpoint(name: string, fault: Fault = (_, __, forward) => forward()): Endpoint {
  const node = createPublicClient({ transport: http(CHAIN_URL, { retryCount: 0 }) });
  const request = ({ method, params }: { method: string; params?: unknown }) =>
    fault(method, (params ?? []) as unknown[], () => node.request({ method, params } as never));
  return { name, client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) };
}

export interface Setup {
  endpoints?: Endpoint[];
  config?: Partial<IndexerConfig>;
  rpc?: RpcOptions;
}

export async function indexerFor(db: pg.Client, chain: DevChain, setup: Setup = {}) {
  const store = new Store(db, CHAIN_ID);
  await store.init(contractsOf(chain));
  const rpc = new Rpc(setup.endpoints ?? [endpoint('node')], CHAIN_ID, quiet, {
    attempts: 3,
    backoffMs: 1,
    maxBackoffMs: 10,
    ...setup.rpc,
  });
  const indexer = new Indexer(store, rpc, { ...configFor(chain), ...setup.config }, quiet);
  const catchUp = async () => {
    while (await indexer.step());
  };
  return { store, indexer, catchUp };
}

/**
 * The oracle: read every log from block zero and add it up in memory. Deliberately shares no code
 * with src/, not even the ABI.
 */
export async function naiveIndex(client: PublicClient, chain: Pick<DevChain, 'token' | 'vault'>, toBlock: bigint) {
  const balances = new Map<string, bigint>();
  const add = (book: string, account: string, delta: bigint) => {
    const key = `${book}:${account.toLowerCase()}`;
    balances.set(key, (balances.get(key) ?? 0n) + delta);
  };
  const range = { fromBlock: 0n, toBlock, strict: true } as const;
  const [transfers, staked, requested, withdrawn] = await Promise.all([
    client.getLogs({
      ...range,
      address: chain.token,
      event: parseAbiItem('event Transfer(address indexed a, address indexed b, uint256 n)'),
    }),
    client.getLogs({
      ...range,
      address: chain.vault,
      event: parseAbiItem('event Staked(address indexed a, uint256 n)'),
    }),
    client.getLogs({
      ...range,
      address: chain.vault,
      event: parseAbiItem('event UnstakeRequested(address indexed a, uint256 n, uint64 t)'),
    }),
    client.getLogs({
      ...range,
      address: chain.vault,
      event: parseAbiItem('event Withdrawn(address indexed a, uint256 n)'),
    }),
  ]);
  for (const { args } of transfers) {
    if (args.a === zeroAddress) add('supply', zeroAddress, args.n);
    else add('token', args.a, -args.n);
    if (args.b === zeroAddress) add('supply', zeroAddress, -args.n);
    else add('token', args.b, args.n);
  }
  for (const { args } of staked) add('staked', args.a, args.n);
  for (const { args } of requested) {
    add('staked', args.a, -args.n);
    add('pending', args.a, args.n);
  }
  for (const { args } of withdrawn) add('pending', args.a, -args.n);

  const logs = [...transfers, ...staked, ...requested, ...withdrawn];
  return { balances, events: logs.map((log) => `${log.blockHash}:${log.logIndex}`).sort() };
}

const withoutZeros = (balances: Iterable<[string, bigint]>) =>
  Object.fromEntries([...balances].filter(([, amount]) => amount !== 0n).sort());

/** What the database says at its own height must equal a full re-index at that height, whatever that height is. */
export async function assertMatchesChain(db: pg.Client, chain: DevChain): Promise<bigint> {
  const { rows } = await db.query<{ indexed_number: bigint }>('SELECT indexed_number FROM sync_state');
  const at = rows[0]!.indexed_number;
  const events = await db.query<{ key: string }>(`SELECT block_hash || ':' || log_index AS key FROM events`);
  const balances = await db.query<{ key: string; amount: bigint }>(
    `SELECT book || ':' || account AS key, amount FROM balances`,
  );
  const expected =
    at < 0n ? { balances: new Map<string, bigint>(), events: [] } : await naiveIndex(chain.client, chain, at);
  assert.deepEqual(events.rows.map((row) => row.key).sort(), expected.events);
  assert.deepEqual(withoutZeros(balances.rows.map((row) => [row.key, row.amount])), withoutZeros(expected.balances));
  return at;
}

/** Caught up, equal to a re-index, and equal to what the contracts themselves say. */
export async function assertInSync(db: pg.Client, chain: DevChain): Promise<void> {
  const at = await assertMatchesChain(db, chain);
  assert.equal(at, await chain.head());
  const audit = await reconcile(db, chain.client, CHAIN_ID, chain, at);
  assert.deepEqual(audit.mismatches, []);
  const gaps = await findGaps(db, chain.client, CHAIN_ID, chain, 0n, at);
  assert.deepEqual([gaps.missing, gaps.extra], [[], []]);
}
