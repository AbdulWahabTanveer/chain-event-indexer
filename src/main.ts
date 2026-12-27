import { parseArgs } from 'node:util';
import { findGaps, reconcile } from './audit.ts';
import { loadConfig } from './config.ts';
import { createClient } from './db.ts';
import { logger } from './log.ts';
import { httpEndpoints, Rpc, shortMessage } from './rpc.ts';
import { startService } from './service.ts';
import { Store } from './store.ts';

const usage = `usage: node src/main.ts <command>

  start                             index and serve the API
  reconcile [--block N]             compare balances with the contracts, at the finalized block by default
  gaps [--from N] [--to N]          fetch the logs again and compare them with ours
  rewind --to N                     drop everything above block N and index it again on the next start

  --rpc URL                         use this node instead of RPC_URLS (reconcile and gaps)
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    block: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    rpc: { type: 'string' },
  },
});

async function main(command: string | undefined): Promise<number> {
  if (!command || !['start', 'reconcile', 'gaps', 'rewind'].includes(command)) {
    process.stderr.write(usage);
    return 2;
  }
  const config = loadConfig();
  const endpoints = httpEndpoints(values.rpc ? [values.rpc] : config.rpcUrls);
  const { chainId } = config;

  if (command === 'start') {
    const stop = await startService(config, endpoints, logger);
    const signal = await new Promise<string>((resolve) => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
    logger.info({ signal }, 'finishing the current step');
    await stop();
    return 0;
  }

  const db = createClient(config.databaseUrl);
  await db.connect();
  try {
    const store = new Store(db, chainId);
    await store.init(config);
    const state = await store.state();
    const rpc = new Rpc(endpoints, chainId, logger);
    const block = (value: string | undefined, fallback: bigint) => (value === undefined ? fallback : BigInt(value));

    if (command === 'rewind') {
      if (values.to === undefined) throw new Error('rewind needs --to');
      if (!(await store.tryLock())) throw new Error('an indexer is running, stop it first');
      // Blocks without events are pruned once final, so land on one we still have the hash of.
      const target = await store.nearestStoredBlock(BigInt(values.to));
      if (target >= state.indexedNumber) throw new Error(`already at ${state.indexedNumber}`);
      const removed = await store.rollback({ number: state.indexedNumber, hash: state.indexedHash }, target, 'rewind');
      console.log(`rewound from ${state.indexedNumber} to ${target}, removed ${removed.events} events`);
      return 0;
    }

    if (command === 'reconcile') {
      const at = block(values.block, state.finalizedNumber);
      if (at > state.indexedNumber) throw new Error(`only indexed up to ${state.indexedNumber}`);
      const { checked, mismatches } = await rpc.run((client) => reconcile(db, client, chainId, config, at));
      for (const m of mismatches) console.log(`${m.what}: database ${m.database}, contract ${m.contract}`);
      console.log(`block ${at}: ${checked} values checked, ${mismatches.length} wrong`);
      return mismatches.length ? 1 : 0;
    }

    const from = block(values.from, state.startBlock);
    const to = block(values.to, state.finalizedNumber);
    const { checked, missing, extra } = await rpc.run((client) => findGaps(db, client, chainId, config, from, to));
    for (const key of missing) console.log(`missing ${key}`);
    for (const key of extra) console.log(`extra   ${key}`);
    console.log(`blocks ${from} to ${to}: ${checked} logs checked, ${missing.length} missing, ${extra.length} extra`);
    return missing.length + extra.length ? 1 : 0;
  } finally {
    await db.end();
  }
}

main(positionals[0]).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    logger.error(shortMessage(error));
    process.exitCode = 1;
  },
);
