import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

export const DATABASE_PORT = 5546;
export const DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${DATABASE_PORT}/postgres`;

/**
 * Postgres compiled to WebAssembly, in memory, behind the real wire protocol. The app connects with
 * the same driver it uses in production. The one big difference: every connection shares a single
 * session, so advisory locks never conflict here.
 */
export async function startDatabase(): Promise<() => Promise<void>> {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: DATABASE_PORT, host: '127.0.0.1', maxConnections: 50 });
  await server.start();
  return async () => {
    await server.stop();
    await db.close();
  };
}
