// Indexes to the head, but freezes around the nth query and asks the parent to kill it. No cleanup
// handler gets to run, which is the point: to the database this looks like an OOM kill.
import { writeSync } from 'node:fs';
import { createPublicClient, http } from 'viem';
import { CHAIN_URL } from '../../dev/chain-url.ts';
import { createClient } from '../../src/db.ts';
import { Indexer } from '../../src/indexer.ts';
import { Rpc } from '../../src/rpc.ts';
import { Store } from '../../src/store.ts';

const { databaseUrl, token, vault, chainId, killAt } = JSON.parse(process.argv[2]!) as {
  databaseUrl: string;
  token: `0x${string}`;
  vault: `0x${string}`;
  chainId: number;
  killAt: number;
};

const db = createClient(databaseUrl);
await db.connect();

const die = () => {
  writeSync(1, 'kill me');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const realQuery = db.query.bind(db) as (...args: unknown[]) => Promise<unknown>;
let queries = 0;
db.query = ((...args: unknown[]) => {
  queries++;
  if (queries !== killAt) return realQuery(...args);
  // Odd: before the query leaves. Even: after the server answered but before we heard, which for a
  // COMMIT is the case where we can't know whether it went through.
  if (killAt % 2) die();
  return realQuery(...args).then(die);
}) as typeof db.query;

const store = new Store(db, chainId);
await store.init({ token, vault, startBlock: 0n });
const quiet = { info() {}, warn() {}, error() {} };
const client = createPublicClient({ transport: http(CHAIN_URL) });
const indexer = new Indexer(
  store,
  new Rpc([{ name: 'node', client }], chainId, quiet),
  { token, vault, finalityDepth: 8n, maxBlockRange: 7n },
  quiet,
);
while (await indexer.step());
await db.end();
