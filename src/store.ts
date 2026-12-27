import type { Hex } from 'viem';
import type { Config } from './config.ts';
import { transaction, type Db } from './db.ts';
import { changesFor, type ChainEvent } from './events.ts';

export interface SyncState {
  startBlock: bigint;
  indexedNumber: bigint;
  indexedHash: Hex | null;
  finalizedNumber: bigint;
  /** Our hash for every block from the finalized one up to the indexed one. */
  recent: Map<bigint, Hex>;
}

export interface Block {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
}

export interface Batch {
  /** Where the reader thought we were. If we're not there any more, the batch is void. */
  after: { number: bigint; hash: Hex | null };
  to: Block | null;
  blocks: Block[];
  events: ChainEvent[];
  head: Block;
  finalizedNumber: bigint;
}

const FEED_KEEP = 100_000n;

/**
 * All writes. Runs on the one connection that holds the advisory lock: if that session dies, the
 * lock and any half-done transaction die with it, so a second writer can never overlap the first.
 */
export class Store {
  private readonly db: Db;
  private readonly chainId: number;

  constructor(db: Db, chainId: number) {
    this.db = db;
    this.chainId = chainId;
  }

  async tryLock(): Promise<boolean> {
    const { rows } = await this.db.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtextextended('chain-event-indexer:' || $1, 0)) AS locked`,
      [String(this.chainId)],
    );
    return rows[0]!.locked;
  }

  async init({ token, vault, startBlock }: Pick<Config, 'token' | 'vault' | 'startBlock'>): Promise<void> {
    const contracts = `token=${token} vault=${vault} from=${startBlock}`.toLowerCase();
    await this.db.query(
      `INSERT INTO sync_state (chain_id, contracts, start_block, indexed_number, finalized_number, head_number)
       VALUES ($1, $2, $3::bigint, $3::bigint - 1, $3::bigint - 1, $3::bigint - 1)
       ON CONFLICT DO NOTHING`,
      [this.chainId, contracts, startBlock],
    );
    const { rows } = await this.db.query<{ contracts: string }>(
      'SELECT contracts FROM sync_state WHERE chain_id = $1',
      [this.chainId],
    );
    // Swapping an address on a live database would leave its history missing without any error.
    if (rows[0]!.contracts !== contracts) {
      throw new Error(`this database was built from "${rows[0]!.contracts}", config says "${contracts}"`);
    }
  }

  async state(): Promise<SyncState> {
    const { rows } = await this.db.query<{
      start_block: bigint;
      indexed_number: bigint;
      indexed_hash: Hex | null;
      finalized_number: bigint;
    }>('SELECT * FROM sync_state WHERE chain_id = $1', [this.chainId]);
    const row = rows[0]!;
    const recent = await this.db.query<{ number: bigint; hash: Hex }>(
      'SELECT number, hash FROM blocks WHERE chain_id = $1 AND number >= $2',
      [this.chainId, row.finalized_number],
    );
    return {
      startBlock: row.start_block,
      indexedNumber: row.indexed_number,
      indexedHash: row.indexed_hash,
      finalizedNumber: row.finalized_number,
      recent: new Map(recent.rows.map((b) => [b.number, b.hash])),
    };
  }

  /** Events, balances, feed and cursor in one transaction. Either the batch happened or it didn't. */
  async append(batch: Batch): Promise<void> {
    await transaction(this.db, async () => {
      const finalizedBefore = await this.lockCursor(batch.after);

      // Name the conflict target: the same block twice is harmless, but a different block at a
      // height we already have must raise, not be skipped.
      await this.db.query(
        `INSERT INTO blocks (chain_id, hash, number, parent_hash, time)
         SELECT $1, hash, number, "parentHash", to_timestamp(timestamp)
         FROM jsonb_to_recordset($2) AS b(hash text, number bigint, "parentHash" text, timestamp bigint)
         ON CONFLICT (chain_id, hash) DO NOTHING`,
        [this.chainId, toJson(batch.blocks)],
      );
      await this.insertEvents(batch.events);

      const to = batch.to ?? batch.after;
      const { rows } = await this.db.query<{ finalized_number: bigint }>(
        `UPDATE sync_state SET
           indexed_number = $2::bigint, indexed_hash = $3,
           finalized_number = greatest(finalized_number, least($4::bigint, $2::bigint)),
           head_number = $5, head_time = to_timestamp($6::bigint), observed_at = now()
         WHERE chain_id = $1 RETURNING finalized_number`,
        [this.chainId, to.number, to.hash, batch.finalizedNumber, batch.head.number, batch.head.timestamp],
      );
      await this.prune(finalizedBefore, rows[0]!.finalized_number);
    });
  }

  /** Undoes every block above `common`. */
  async rollback(
    after: Batch['after'],
    common: bigint,
    reason: 'reorg' | 'rewind',
  ): Promise<{ blocks: number; events: number }> {
    return transaction(this.db, async () => {
      await this.lockCursor(after);
      const above = [this.chainId, common];

      const feed = await this.db.query(
        `INSERT INTO feed (chain_id, kind, event)
         SELECT chain_id, 'removed', event_json(events) FROM events
         WHERE chain_id = $1 AND block_number > $2 ORDER BY block_number DESC, log_index DESC`,
        above,
      );
      // Summed again from what survives instead of subtracting, so nothing carries over from the
      // dead fork. Has to run before the delete below, which is what says who was affected.
      await this.db.query(
        `UPDATE balances b SET amount = (
           SELECT coalesce(sum(delta), 0) FROM balance_changes c
           WHERE c.chain_id = b.chain_id AND c.account = b.account AND c.book = b.book AND c.block_number <= $2)
         WHERE chain_id = $1 AND (book, account) IN (
           SELECT book, account FROM balance_changes WHERE chain_id = $1 AND block_number > $2)`,
        above,
      );
      const blocks = await this.db.query('DELETE FROM blocks WHERE chain_id = $1 AND number > $2', above);
      await this.db.query(
        `UPDATE sync_state SET
           indexed_number = $2::bigint,
           indexed_hash = (SELECT hash FROM blocks WHERE chain_id = $1 AND number = $2::bigint),
           finalized_number = least(finalized_number, $2::bigint)
         WHERE chain_id = $1`,
        above,
      );
      await this.db.query(
        `INSERT INTO rollbacks (chain_id, common_block, reason, blocks_removed, events_removed)
         VALUES ($1, $2, $3, $4, $5)`,
        [...above, reason, blocks.rowCount, feed.rowCount],
      );
      return { blocks: blocks.rowCount!, events: feed.rowCount! };
    });
  }

  /** Closest block at or below `number` that we still have a hash for. */
  async nearestStoredBlock(number: bigint): Promise<bigint> {
    const { rows } = await this.db.query<{ number: bigint }>(
      `SELECT coalesce(
         (SELECT max(number) FROM blocks WHERE chain_id = $1 AND number <= $2),
         start_block - 1) AS number
       FROM sync_state WHERE chain_id = $1`,
      [this.chainId, number],
    );
    return rows[0]!.number;
  }

  private async lockCursor(after: Batch['after']): Promise<bigint> {
    const { rows } = await this.db.query<{
      indexed_number: bigint;
      indexed_hash: Hex | null;
      finalized_number: bigint;
    }>('SELECT * FROM sync_state WHERE chain_id = $1 FOR UPDATE', [this.chainId]);
    const row = rows[0]!;
    if (row.indexed_number !== after.number || row.indexed_hash !== after.hash) {
      throw new Error(`cursor is at ${row.indexed_number}, this batch follows ${after.number}`);
    }
    return row.finalized_number;
  }

  private async insertEvents(events: ChainEvent[]): Promise<void> {
    if (events.length === 0) return;
    // Nodes do sometimes return a log twice. Only rows that really went in may touch balances.
    const inserted = await this.db.query<{ block_hash: Hex; log_index: number }>(
      `INSERT INTO events (chain_id, block_hash, log_index, block_number, tx_hash, contract, name, args)
       SELECT $1, "blockHash", "logIndex", "blockNumber", "txHash", contract, name, args
       FROM jsonb_to_recordset($2) AS e("blockHash" text, "logIndex" integer, "blockNumber" bigint,
         "txHash" text, contract text, name text, args jsonb)
       ON CONFLICT (chain_id, block_hash, log_index) DO NOTHING
       RETURNING block_hash, log_index`,
      [this.chainId, toJson(events)],
    );
    const isNew = new Set(inserted.rows.map((row) => `${row.block_hash}:${row.log_index}`));
    const changes = events
      // delete() is true once per key, which also drops the second copy inside this batch.
      .filter((event) => isNew.delete(`${event.blockHash}:${event.logIndex}`))
      .flatMap((event) => changesFor(event).map((change, part) => ({ ...event, ...change, part })));

    // Two steps because Postgres checks `amount >= 0` on the row proposed for insert before it
    // looks for a conflict, so ON CONFLICT DO UPDATE fails on any net outflow.
    await this.db.query(
      `INSERT INTO balances (chain_id, book, account, amount)
       SELECT DISTINCT $1::bigint, book, account, 0 FROM jsonb_to_recordset($2) AS c(book text, account text)
       ON CONFLICT DO NOTHING`,
      [this.chainId, toJson(changes)],
    );
    await this.db.query(
      `WITH added AS (
         INSERT INTO balance_changes (chain_id, block_hash, log_index, part, block_number, book, account, delta)
         SELECT $1, "blockHash", "logIndex", part, "blockNumber", book, account, delta
         FROM jsonb_to_recordset($2) AS c("blockHash" text, "logIndex" integer, part smallint,
           "blockNumber" bigint, book text, account text, delta numeric)
         RETURNING book, account, delta
       ), net AS (SELECT book, account, sum(delta) AS delta FROM added GROUP BY book, account)
       UPDATE balances b SET amount = b.amount + net.delta FROM net
       WHERE b.chain_id = $1 AND b.book = net.book AND b.account = net.account`,
      [this.chainId, toJson(changes)],
    );
    await this.db.query(
      `INSERT INTO feed (chain_id, kind, event)
       SELECT e.chain_id, 'added', event_json(e) FROM events e
       WHERE e.chain_id = $1 AND e.block_number BETWEEN $2 AND $3
       ORDER BY e.block_number, e.log_index`,
      [this.chainId, events[0]!.blockNumber, events.at(-1)!.blockNumber],
    );
  }

  private async prune(finalizedBefore: bigint, finalized: bigint): Promise<void> {
    if (finalized === finalizedBefore) return;
    await this.db.query(
      `DELETE FROM blocks b WHERE chain_id = $1 AND number >= $2 AND number < $3
         AND NOT EXISTS (SELECT FROM events e WHERE e.chain_id = b.chain_id AND e.block_hash = b.hash)`,
      [this.chainId, finalizedBefore, finalized],
    );
    await this.db.query(
      `WITH gone AS (
         DELETE FROM feed WHERE chain_id = $1 AND seq <= (SELECT max(seq) FROM feed) - $2::bigint RETURNING seq)
       UPDATE sync_state SET feed_floor = (SELECT max(seq) FROM gone)
       WHERE chain_id = $1 AND EXISTS (SELECT FROM gone)`,
      [this.chainId, FEED_KEEP],
    );
  }
}

const toJson = (rows: object[]) =>
  JSON.stringify(rows, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
