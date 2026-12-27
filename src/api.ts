import { once } from 'node:events';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Config } from './config.ts';
import type { Metrics } from './metrics.ts';
import { StaleCursorError, type EventQuery, type Finality, type Reader } from './reader.ts';
import { sleep } from './rpc.ts';

const finality = { enum: ['latest', 'confirmed', 'finalized'], default: 'latest' };
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' };
const STREAM_POLL_MS = 500;

export function createApi(
  reader: Reader,
  metrics: Metrics,
  config: Pick<Config, 'maxLagBlocks' | 'maxSilenceMs'>,
  logger: FastifyBaseLogger,
): FastifyInstance {
  const app = Fastify({ loggerInstance: logger, logController: new LogController({ disableRequestLogging: true }) });

  app.get('/healthz', () => ({ ok: true }));

  app.get('/readyz', async (_, reply) => {
    const status = await reader.status();
    const problem = !status.observed_at
      ? 'nothing indexed yet'
      : // Lag is only as fresh as the last commit. A dead writer would report zero for ever.
        Date.now() - status.observed_at.getTime() > config.maxSilenceMs
        ? 'the writer has gone quiet'
        : status.head_number - status.indexed_number > config.maxLagBlocks
          ? 'too far behind the head'
          : undefined;
    return reply.code(problem ? 503 : 200).send(problem ? { ready: false, problem } : { ready: true });
  });

  app.get('/metrics', async (_, reply) => {
    return reply.type(metrics.contentType).send(await metrics.render());
  });

  app.get('/v1/status', async () => {
    const status = await reader.status();
    return {
      head: Number(status.head_number),
      indexed: Number(status.indexed_number),
      indexedHash: status.indexed_hash,
      confirmed: Number(status.confirmed_number),
      finalized: Number(status.finalized_number),
      reorgs: Number(status.reorgs),
    };
  });

  app.get<{ Params: { address: string }; Querystring: { finality: Finality } }>(
    '/v1/accounts/:address',
    {
      schema: {
        params: { type: 'object', properties: { address } },
        querystring: { type: 'object', properties: { finality } },
      },
    },
    (request) => reader.account(request.params.address.toLowerCase(), request.query.finality),
  );

  app.get<{ Querystring: EventQuery }>(
    '/v1/events',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            finality,
            limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
            name: { enum: ['Transfer', 'Staked', 'UnstakeRequested', 'Withdrawn'] },
            account: address,
            cursor: { type: 'string', pattern: '^0x[0-9a-f]{64}-[0-9]{1,9}$' },
          },
        },
      },
    },
    async (request, reply) => {
      const { account, ...query } = request.query;
      try {
        return await reader.events({ ...query, ...(account && { account: account.toLowerCase() }) });
      } catch (error) {
        if (error instanceof StaleCursorError) return reply.code(409).send({ error: error.message });
        throw error;
      }
    },
  );

  const seq = { type: 'string', pattern: '^[0-9]{1,18}$' };
  app.get<{ Querystring: { after?: string }; Headers: { 'last-event-id'?: string } }>(
    '/v1/stream',
    {
      schema: {
        querystring: { type: 'object', properties: { after: seq } },
        headers: { type: 'object', properties: { 'last-event-id': seq } },
      },
    },
    async (request, reply) => {
      const from = request.headers['last-event-id'] ?? request.query.after;
      let last = from === undefined ? (await reader.status()).feed_seq : BigInt(from);
      // 410 also stops a browser's EventSource from reconnecting with the same dead position.
      if (!(await reader.feed(last, 1))) return reply.code(410).send({ error: 'too old, reload and start again' });

      reply.hijack();
      const { raw } = reply;
      raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      raw.write(': connected\n\n');
      streams.add(raw);
      raw.on('close', () => streams.delete(raw));

      let quietSince = Date.now();
      try {
        while (raw.writable) {
          const entries = await reader.feed(last, 500);
          if (!entries) return;
          for (const { seq, kind, event } of entries) {
            const text = `id: ${seq}\nevent: ${kind}\ndata: ${JSON.stringify(event)}\n\n`;
            const flushed = raw.write(text);
            last = seq;
            // A slow reader holds up its own stream, not this process's memory.
            if (!flushed && raw.writable) await Promise.race([once(raw, 'drain'), once(raw, 'close')]);
          }
          if (entries.length > 0) quietSince = Date.now();
          else if (Date.now() - quietSince > 15_000) {
            raw.write(': still here\n\n');
            quietSince = Date.now();
          }
          if (entries.length < 500) await sleep(STREAM_POLL_MS);
        }
      } finally {
        raw.end();
      }
    },
  );

  const streams = new Set<{ end: () => void }>();
  app.addHook('preClose', (done) => {
    for (const stream of streams) stream.end();
    done();
  });

  return app;
}
