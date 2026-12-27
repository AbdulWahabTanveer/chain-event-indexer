// Everything the indexer needs, without Docker: a chain, a database, and someone using the contracts.
import { sleep } from '../src/rpc.ts';
import { CHAIN_URL } from './chain-url.ts';
import { DevChain } from './chain.ts';
import { DATABASE_URL, startDatabase } from './database.ts';

const stopDatabase = await startDatabase();
const chain = await DevChain.start(Date.now());
console.log(`chain     ${CHAIN_URL}\ndatabase  ${DATABASE_URL}\ntoken     ${chain.token}\nvault     ${chain.vault}\n`);
console.log('A block every second, a 3 block reorg every 15. In another terminal: npm start');

let running = true;
process.once('SIGINT', () => (running = false));

for (let i = 1; running; i++) {
  await chain.traffic(1);
  if (i % 15 === 0) {
    await chain.reorg(3);
    console.log(`reorg: the last 3 blocks were replaced, head is now ${await chain.head()}`);
  }
  await sleep(1000);
}
await chain.stop();
await stopDatabase();
