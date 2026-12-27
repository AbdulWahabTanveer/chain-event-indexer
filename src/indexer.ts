import type { Address, PublicClient } from 'viem';
import type { Config } from './config.ts';
import { eventAbi, type ChainEvent } from './events.ts';
import type { Logger } from './log.ts';
import { DeepReorgError, type Rpc } from './rpc.ts';
import type { Batch, Block, Store, SyncState } from './store.ts';

/** Blocks per step once we're past the finalized one, where every header has to be checked. */
const TAIL_BLOCKS = 50n;

export type IndexerConfig = Pick<Config, 'token' | 'vault' | 'finalityDepth' | 'maxBlockRange'>;

type Next = { kind: 'append'; batch: Batch } | { kind: 'rollback'; common: bigint };

export class Indexer {
  private readonly store: Store;
  private readonly rpc: Rpc;
  private readonly config: IndexerConfig;
  private readonly log: Logger;
  private readonly contracts: Address[];
  /** Blocks per eth_getLogs. Shrinks when a node refuses and creeps back up. */
  range: bigint;

  constructor(store: Store, rpc: Rpc, config: IndexerConfig, log: Logger) {
    this.store = store;
    this.rpc = rpc;
    this.config = config;
    this.log = log;
    this.contracts = [config.token, config.vault];
    this.range = config.maxBlockRange;
  }

  /**
   * One step: read from the chain, then write once. All reading finishes before the transaction
   * starts, so a crash or a bad node at any point leaves the previous step intact.
   * Returns true while there is more to do right away.
   */
  async step(): Promise<boolean> {
    const state = await this.store.state();
    const next = await this.rpc.run((client) => this.readNext(client, state));
    const after = { number: state.indexedNumber, hash: state.indexedHash };

    if (next.kind === 'rollback') {
      const removed = await this.store.rollback(after, next.common, 'reorg');
      this.log.warn({ common: next.common, from: after.number, removed }, 'reorg rolled back');
      return true;
    }
    const { batch } = next;
    await this.store.append(batch);
    if (batch.to) {
      this.log.info({ to: batch.to.number, head: batch.head.number, events: batch.events.length }, 'indexed');
    }
    return (batch.to?.number ?? after.number) < batch.head.number;
  }

  private async readNext(client: PublicClient, state: SyncState): Promise<Next> {
    const head: Block = await client.getBlock({ blockTag: 'latest' });
    const { finalityDepth } = this.config;
    const finalizedNumber =
      finalityDepth === undefined
        ? (await client.getBlock({ blockTag: 'finalized' })).number
        : head.number - finalityDepth;

    if (state.indexedNumber >= state.startBlock) {
      // Compare at a height both sides have. A shorter chain isn't proof of a reorg, it's usually
      // just a slower node, so roll back only on a different hash at the same height.
      const height = head.number < state.indexedNumber ? head.number : state.indexedNumber;
      const known = state.recent.get(height);
      const block = height === head.number ? head : await client.getBlock({ blockNumber: height });
      if (known && known !== block.hash) {
        return { kind: 'rollback', common: await this.findCommonBlock(client, state, height) };
      }
      if (head.number < state.indexedNumber) {
        throw new Error(`node is at ${head.number}, behind our ${state.indexedNumber}`);
      }
    }

    const from = state.indexedNumber + 1n;
    const base = { after: { number: state.indexedNumber, hash: state.indexedHash }, head, finalizedNumber };
    if (from > head.number) return { kind: 'append', batch: { ...base, to: null, blocks: [], events: [] } };

    const read =
      from <= finalizedNumber
        ? await this.readFinalized(client, from, finalizedNumber)
        : await this.readTail(client, from, head, state.indexedHash);
    return { kind: 'append', batch: { ...base, ...read } };
  }

  /** History can't change any more, so take it in wide ranges and fetch only the headers we need. */
  private async readFinalized(client: PublicClient, from: bigint, finalized: bigint) {
    const pages = client.iterateLogs({
      address: this.contracts,
      events: eventAbi,
      strict: true,
      fromBlock: from,
      toBlock: finalized,
      blockRange: this.range,
    });
    // viem halves the page until the node accepts it. Only the first page is used, and its size is
    // remembered so the next step doesn't start with a refusal.
    const { value: page } = await pages.next();
    const to = page!.toBlock;
    const size = to - from + 1n;
    if (size < this.range && to < finalized) this.range = size;
    else this.range = min((this.range * 5n) / 4n + 1n, this.config.maxBlockRange);

    const numbers = [...new Set([...page!.logs.map((log) => log.blockNumber), to])];
    const blocks: Block[] = await Promise.all(numbers.map((n) => client.getBlock({ blockNumber: n })));
    return { to: blocks.at(-1)!, blocks: blocks.map(pick), events: toEvents(page!.logs, blocks) };
  }

  /** Near the head, walk block by block and prove each one builds on the last. */
  private async readTail(client: PublicClient, from: bigint, head: Block, parent: string | null) {
    const to = min(head.number, from + TAIL_BLOCKS - 1n);
    const numbers = Array.from({ length: Number(to - from + 1n) }, (_, i) => from + BigInt(i));
    const blocks: Block[] = await Promise.all(numbers.map((n) => client.getBlock({ blockNumber: n })));
    let expected = parent;
    for (const block of blocks) {
      if (expected && block.parentHash !== expected) throw new Error(`chain moved while reading ${block.number}`);
      expected = block.hash;
    }
    // Asked for by hash, so the logs belong to exactly the headers checked above.
    const logs = await Promise.all(
      blocks.map((block) =>
        client.getLogs({ address: this.contracts, events: eventAbi, strict: true, blockHash: block.hash }),
      ),
    );
    return { to: blocks.at(-1)!, blocks: blocks.map(pick), events: toEvents(logs.flat(), blocks) };
  }

  private async findCommonBlock(client: PublicClient, state: SyncState, from: bigint): Promise<bigint> {
    for (let number = from - 1n; number >= state.finalizedNumber; number--) {
      if (number < state.startBlock) return number;
      const { hash } = await client.getBlock({ blockNumber: number });
      if (state.recent.get(number) === hash) return number;
    }
    throw new DeepReorgError(
      `block ${state.finalizedNumber} was final here and the node now has a different chain below it`,
    );
  }
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

const pick = ({ number, hash, parentHash, timestamp }: Block): Block => ({ number, hash, parentHash, timestamp });

type DecodedLog = {
  address: string;
  blockNumber: bigint;
  blockHash: `0x${string}`;
  logIndex: number;
  transactionHash: `0x${string}`;
  eventName: string;
  args: object;
};

function toEvents(logs: DecodedLog[], blocks: Block[]): ChainEvent[] {
  const hashes = new Set(blocks.map((block) => block.hash));
  const events = logs.map((log) => {
    if (!hashes.has(log.blockHash)) throw new Error(`log from ${log.blockHash}, which is not in this batch`);
    return {
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      logIndex: log.logIndex,
      txHash: log.transactionHash,
      contract: log.address.toLowerCase(),
      name: log.eventName,
      args: Object.fromEntries(Object.entries(log.args).map(([key, value]) => [key, String(value).toLowerCase()])),
    };
  });
  return events.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
}
