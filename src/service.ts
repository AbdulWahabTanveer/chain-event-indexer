import type { FastifyBaseLogger } from 'fastify';
import { createPublicClient, webSocket } from 'viem';
import { createApi } from './api.ts';
import type { Config } from './config.ts';
import { createClient, createPool, migrate } from './db.ts';
import { Indexer } from './indexer.ts';
import { createMetrics } from './metrics.ts';
import { Reader } from './reader.ts';
import { DeepReorgError, Rpc, RpcUnavailableError, shortMessage, type Endpoint } from './rpc.ts';
import { Store } from './store.ts';

const STANDBY_RETRY_MS = 3000;
const CLOSE_GRACE_MS = 1000;

/** Runs the API and the writer. Start as many as you like: one writes, the rest serve reads and wait. */
export async function startService(config: Config, endpoints: Endpoint[], log: FastifyBaseLogger) {
  const { chainId } = config;
  const pool = createPool(config.databaseUrl);
  pool.on('error', (error) => log.warn({ error: error.message }, 'idle database connection lost'));
  const setup = await pool.connect();
  try {
    await migrate(setup);
    await new Store(setup, chainId).init(config);
  } finally {
    setup.release();
  }

  const reader = new Reader(pool, chainId, config.confirmations);
  const metrics = createMetrics(reader);
  const api = createApi(reader, metrics, config, log);
  await api.listen({ port: config.port, host: config.host });

  const stopping = new AbortController();
  const { signal } = stopping;
  let wake = () => {};
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const rpc = new Rpc(endpoints, chainId, log, {
    onError: (endpoint) => metrics.rpcErrors.inc({ endpoint }),
    signal,
  });

  /** Holds one database session for as long as it is the writer. */
  async function write(): Promise<void> {
    const db = createClient(config.databaseUrl);
    db.on('error', (error) => log.warn({ error: error.message }, 'writer connection lost'));
    await db.connect();
    try {
      const store = new Store(db, chainId);
      while (!signal.aborted && !(await store.tryLock())) await pause(STANDBY_RETRY_MS);
      if (!signal.aborted) log.info('this instance is the writer');

      const indexer = new Indexer(store, rpc, config, log);
      while (!signal.aborted) {
        try {
          if (!(await indexer.step())) await pause(config.pollMs);
        } catch (error) {
          if (!(error instanceof RpcUnavailableError)) throw error;
          log.error({ error: error.message }, 'no usable rpc endpoint');
          // Maybe the nodes are down, maybe they time out on ranges this wide. Assume both.
          indexer.range = indexer.range / 2n || 1n;
          await pause(config.pollMs);
        }
      }
    } finally {
      await db.end().catch(() => {});
    }
  }

  const writer = (async () => {
    while (!signal.aborted) {
      try {
        await write();
      } catch (error) {
        log.error({ error: shortMessage(error) }, 'writer stopped');
        // Stay up: finalized reads are still right, and /readyz goes red once the writer is quiet.
        if (error instanceof DeepReorgError) return;
        await pause(STANDBY_RETRY_MS);
      }
    }
  })();

  // New heads over WebSocket only cut the wait short. Nothing is read from them, so a dropped
  // socket costs latency and never data.
  const unwatch = config.wsUrl
    ? createPublicClient({ transport: webSocket(config.wsUrl) }).watchBlockNumber({
        onBlockNumber: () => wake(),
        onError: (error) => log.warn({ error: shortMessage(error) }, 'websocket'),
      })
    : () => {};

  return async function stop() {
    unwatch();
    stopping.abort();
    wake();
    await writer;
    // close() waits for keep-alive sockets it doesn't consider idle, and a stream that has just ended
    // is one. Left alone that took 70 seconds.
    const grace = setTimeout(() => api.server.closeAllConnections(), CLOSE_GRACE_MS);
    await api.close();
    clearTimeout(grace);
    await pool.end();
  };
}
