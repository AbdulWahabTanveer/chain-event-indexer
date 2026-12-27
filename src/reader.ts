import type pg from 'pg';
import { snapshot, type Db } from './db.ts';
import type { Book } from './events.ts';

export type Finality = 'latest' | 'confirmed' | 'finalized';

export interface SyncRow {
  indexed_number: bigint;
  indexed_hash: string | null;
  finalized_number: bigint;
  head_number: bigint;
  head_time: Date | null;
  observed_at: Date | null;
  feed_floor: bigint;
  feed_seq: bigint;
}

export interface EventQuery {
  finality: Finality;
  limit: number;
  name?: string;
  account?: string;
  cursor?: string;
}

export class StaleCursorError extends Error {}

/** All reads. Each method sees one snapshot, so the block it reports is the block the data is from. */
export class Reader {
  private readonly pool: pg.Pool;
  private readonly chainId: number;
  private readonly confirmations: bigint;

  constructor(pool: pg.Pool, chainId: number, confirmations: bigint) {
    this.pool = pool;
    this.chainId = chainId;
    this.confirmations = confirmations;
  }

  async status() {
    return snapshot(this.pool, async (db) => {
      const row = await this.syncRow(db);
      const { rows } = await db.query<{ reorgs: bigint }>(
        `SELECT count(*) AS reorgs FROM rollbacks WHERE chain_id = $1 AND reason = 'reorg'`,
        [this.chainId],
      );
      return { ...row, confirmed_number: this.bound(row, 'confirmed'), reorgs: rows[0]!.reorgs };
    });
  }

  async account(address: string, finality: Finality) {
    return snapshot(this.pool, async (db) => {
      const row = await this.syncRow(db);
      const bound = this.bound(row, finality);
      const balances = await balancesAt(db, this.chainId, bound, address);
      const amount = (book: Book) => balances.get(`${book}:${address}`) ?? 0n;
      const pending = amount('pending');
      const unlock = await db.query<{ unlock_at: string }>(
        `SELECT args->>'unlockAt' AS unlock_at FROM events e JOIN balance_changes c USING (chain_id, block_hash, log_index)
         WHERE c.chain_id = $1 AND c.account = $2 AND c.book = 'pending' AND c.delta > 0 AND c.block_number <= $3
         ORDER BY c.block_number DESC, c.log_index DESC LIMIT 1`,
        [this.chainId, address, bound],
      );
      return {
        address,
        token: amount('token').toString(),
        staked: amount('staked').toString(),
        pending: pending.toString(),
        unlockAt: pending > 0n ? Number(unlock.rows[0]!.unlock_at) : null,
        asOfBlock: Number(bound),
        // Open the stream after this number and nothing is missed or seen twice.
        ...(finality === 'latest' && { streamAfter: Number(row.feed_seq) }),
      };
    });
  }

  async events({ finality, limit, name, account, cursor }: EventQuery) {
    return snapshot(this.pool, async (db) => {
      const bound = this.bound(await this.syncRow(db), finality);
      const after = cursor ? await this.resolveCursor(db, cursor) : { block: -1n, logIndex: -1 };
      const { rows } = await db.query<{ block_hash: string; log_index: number; json: object }>(
        `SELECT e.block_hash, e.log_index, event_json(e) AS json FROM events e
         WHERE e.chain_id = $1 AND e.block_number <= $2 AND (e.block_number, e.log_index) > ($3, $4)
           AND ($5::text IS NULL OR e.name = $5)
           AND ($6::text IS NULL OR EXISTS (
             SELECT FROM balance_changes c WHERE c.chain_id = e.chain_id AND c.block_hash = e.block_hash
               AND c.log_index = e.log_index AND c.account = $6))
         ORDER BY e.block_number, e.log_index LIMIT $7`,
        [this.chainId, bound, after.block, after.logIndex, name, account, limit],
      );
      const last = rows.at(-1);
      return {
        asOfBlock: Number(bound),
        events: rows.map((row) => row.json),
        nextCursor: rows.length === limit ? `${last!.block_hash}-${last!.log_index}` : null,
      };
    });
  }

  /** Feed entries after `seq`. Undefined when some of them were already pruned. */
  async feed(seq: bigint, limit: number) {
    return snapshot(this.pool, async (db) => {
      const row = await this.syncRow(db);
      if (seq < row.feed_floor) return undefined;
      const { rows } = await db.query<{ seq: bigint; kind: string; event: object }>(
        'SELECT seq, kind, event FROM feed WHERE chain_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
        [this.chainId, seq, limit],
      );
      return rows;
    });
  }

  private async syncRow(db: Db): Promise<SyncRow> {
    const { rows } = await db.query<SyncRow>(
      `SELECT *, (SELECT coalesce(max(seq), 0) FROM feed) AS feed_seq FROM sync_state WHERE chain_id = $1`,
      [this.chainId],
    );
    return rows[0]!;
  }

  private bound(row: SyncRow, finality: Finality): bigint {
    if (finality === 'latest') return row.indexed_number;
    if (finality === 'finalized') return row.finalized_number;
    const deepEnough = row.head_number - this.confirmations;
    const capped = deepEnough < row.indexed_number ? deepEnough : row.indexed_number;
    return capped > row.finalized_number ? capped : row.finalized_number;
  }

  /**
   * The cursor names the last event the client saw by block hash. If a reorg took that block away,
   * carrying on from the same height would silently skip its replacement.
   */
  private async resolveCursor(db: Db, cursor: string) {
    const [hash, logIndex] = cursor.split('-');
    const { rows } = await db.query<{ block_number: bigint }>(
      'SELECT block_number FROM events WHERE chain_id = $1 AND block_hash = $2 AND log_index = $3',
      [this.chainId, hash, logIndex],
    );
    if (!rows[0])
      throw new StaleCursorError('that block is no longer on the chain, start again from the last finalized page');
    return { block: rows[0].block_number, logIndex: Number(logIndex) };
  }
}

/** Balances as they stood at `block`: today's sums minus whatever happened since. Keyed `book:account`. */
export async function balancesAt(
  db: Db,
  chainId: number,
  block: bigint,
  account?: string,
): Promise<Map<string, bigint>> {
  const { rows } = await db.query<{ book: string; account: string; amount: bigint }>(
    `SELECT b.book, b.account, b.amount - coalesce((
        SELECT sum(delta) FROM balance_changes c
        WHERE c.chain_id = b.chain_id AND c.account = b.account AND c.book = b.book AND c.block_number > $2), 0) AS amount
     FROM balances b WHERE b.chain_id = $1 AND ($3::text IS NULL OR b.account = $3) ORDER BY b.book, b.account`,
    [chainId, block, account ?? null],
  );
  return new Map(rows.map((row) => [`${row.book}:${row.account}`, row.amount]));
}
