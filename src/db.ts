import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

// Every int8 and numeric in this schema is a whole number, and none of them may pass through a
// JS number on the way out.
const BIGINT_OIDS = new Set([20, 1700]);
const types: pg.CustomTypesConfig = {
  getTypeParser: (oid, format) =>
    BIGINT_OIDS.has(oid) ? BigInt : (pg.types.getTypeParser(oid, format) as (value: string) => unknown),
};

export type Db = pg.ClientBase;

export const createPool = (connectionString: string) => new pg.Pool({ connectionString, types, max: 10 });
export const createClient = (connectionString: string) => new pg.Client({ connectionString, types });

export async function transaction<T>(db: Db, work: () => Promise<T>, mode = ''): Promise<T> {
  await db.query(`BEGIN ${mode}`);
  try {
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    // If the connection is what failed, the server rolls back by itself. Keep the first error.
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** All queries inside see the same commit, so a balance and its block number always belong together. */
export async function snapshot<T>(pool: pg.Pool, read: (db: Db) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    return await transaction(db, () => read(db), 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
  } finally {
    db.release();
  }
}

const migrationsDir = new URL('../migrations/', import.meta.url);

export async function migrate(db: Db): Promise<void> {
  await transaction(db, async () => {
    // Two instances starting together would both try to create the tables.
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('chain-event-indexer:migrate', 0))`);
    await db.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)');
    const done = await db.query<{ name: string }>('SELECT name FROM migrations');
    const applied = new Set(done.rows.map((row) => row.name));
    for (const file of (await readdir(migrationsDir)).sort()) {
      if (applied.has(file)) continue;
      await db.query(await readFile(new URL(file, migrationsDir), 'utf8'));
      await db.query('INSERT INTO migrations VALUES ($1)', [file]);
    }
  });
}
