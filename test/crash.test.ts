import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import type pg from 'pg';
import { DevChain } from '../dev/chain.ts';
import { CHAIN_URL } from '../dev/chain-url.ts';
import {
  assertInSync,
  assertMatchesChain,
  CHAIN_ID,
  databaseUrl,
  freshDatabase,
  indexerFor,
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

const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });

async function killWhenAsked(child: ChildProcess): Promise<boolean> {
  let asked = false;
  child.stdout!.once('data', () => {
    asked = true;
    child.kill('SIGKILL');
  });
  const [code] = (await once(child, 'exit')) as [number | null];
  if (!asked) assert.equal(code, 0, 'the worker failed on its own');
  return asked;
}

test('killed around any query of a step, it resumes with nothing lost and nothing twice', async (t) => {
  await chain.traffic(60);
  await (await indexerFor(db, chain)).store.state();
  let kills = 0;
  // A step that writes events is 13 queries, after 2 to start up. Go past that, so every one gets hit.
  for (let killAt = 3; killAt <= 20; killAt++) {
    const options = { databaseUrl, token: chain.token, vault: chain.vault, chainId: CHAIN_ID, killAt };
    if (await killWhenAsked(run(['test/support/crash-worker.ts', JSON.stringify(options)]))) kills++;
    await assertMatchesChain(db, chain);
  }
  assert.ok(kills >= 14, `only ${kills} kills`);
  t.diagnostic(`${kills} kills`);
  await (await indexerFor(db, chain)).catchUp();
  await assertInSync(db, chain);
});

test('the whole service, killed at random under live traffic and reorgs', { timeout: 60_000 }, async () => {
  const env = {
    DATABASE_URL: databaseUrl,
    CHAIN_ID: String(CHAIN_ID),
    RPC_URLS: CHAIN_URL,
    WS_URL: CHAIN_URL.replace('http', 'ws'),
    TOKEN_ADDRESS: chain.token,
    VAULT_ADDRESS: chain.vault,
    FINALITY_DEPTH: '8',
    MAX_BLOCK_RANGE: '7',
    POLL_MS: '50',
    LOG_LEVEL: 'fatal',
  };
  const start = () => run(['src/main.ts', 'start'], env);
  const status = async () =>
    (await fetch('http://127.0.0.1:4100/v1/status').then(
      (r) => r.json(),
      () => undefined,
    )) as { head: number; indexed: number; indexedHash: string } | undefined;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  await chain.traffic(30);
  for (let round = 0; round < 4; round++) {
    const child = start();
    while (!(await status())) await pause(20);
    for (let i = 0; i < 5; i++) {
      await chain.traffic(3);
      if (i % 2) await chain.reorg(4);
      await pause(Math.random() * 60);
    }
    child.kill('SIGKILL');
    await once(child, 'exit');
  }

  const child = start();
  const head = await chain.client.getBlock();
  while ((await status())?.indexedHash !== head.hash) await pause(20);
  child.kill('SIGKILL');
  await once(child, 'exit');
  await assertInSync(db, chain);
});
