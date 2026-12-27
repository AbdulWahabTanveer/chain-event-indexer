import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { toEventSelector, type AbiEvent } from 'viem';
import hre from 'hardhat';
import type pg from 'pg';
import { pino } from 'pino';
import { DevChain } from '../dev/chain.ts';
import { eventAbi, tokenAbi, vaultAbi } from '../src/events.ts';
import { startService } from '../src/service.ts';
import { configFor, endpoint, freshDatabase, startTestDatabase } from './support/harness.ts';

const API = 'http://127.0.0.1:4100';
const silent = pino({ level: 'silent' });

let chain: DevChain;
let db: pg.Client;
let stopDatabase: () => Promise<void>;
let stopService: (() => Promise<void>) | undefined;

before(async () => {
  stopDatabase = await startTestDatabase();
  chain = await DevChain.start();
});
after(async () => {
  await stopService?.();
  await db?.end();
  await chain?.stop();
  await stopDatabase?.();
});
beforeEach(async () => {
  await stopService?.();
  await db?.end();
  db = await freshDatabase();
  await chain.reset(1);
  await chain.traffic(40);
  stopService = await startService(configFor(chain), [endpoint('node')], silent);
  await inStep();
});

interface Event {
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  name: string;
}
const keyOf = (event: Event) => `${event.blockHash}:${event.logIndex}`;

async function get<T>(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(API + path, { headers });
  return { status: response.status, body: (await response.json()) as T };
}

async function inStep() {
  const { hash } = await chain.client.getBlock();
  while ((await get<{ indexedHash: string }>('/v1/status')).body.indexedHash !== hash) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const storedEvents = async () =>
  (await db.query<{ key: string }>(`SELECT block_hash || ':' || log_index AS key FROM events`)).rows
    .map((row) => row.key)
    .sort();

test('account figures match the contract at the block they claim, for every finality', async () => {
  for (const account of await chain.client.getAddresses().then((all) => all.slice(0, 6))) {
    const heights = new Set<number>();
    for (const finality of ['latest', 'confirmed', 'finalized']) {
      const { body } = await get<Record<string, string | number | null>>(
        `/v1/accounts/${account}?finality=${finality}`,
      );
      const at = { blockNumber: BigInt(body.asOfBlock!) };
      const [staked, pending, unlockAt] = await chain.client.readContract({
        address: chain.vault,
        abi: vaultAbi,
        functionName: 'positions',
        args: [account],
        ...at,
      });
      const token = await chain.client.readContract({
        address: chain.token,
        abi: tokenAbi,
        functionName: 'balanceOf',
        args: [account],
        ...at,
      });
      assert.deepEqual(
        [body.token, body.staked, body.pending, body.unlockAt ?? 0],
        [token.toString(), staked.toString(), pending.toString(), Number(unlockAt)],
      );
      heights.add(body.asOfBlock as number);
    }
    assert.equal(heights.size, 3);
  }
});

test('pages add up to every event, and finalized pages stop at the finalized block', async () => {
  const walk = async (query: string) => {
    const events: Event[] = [];
    let cursor = '';
    for (;;) {
      const { body } = await get<{ events: Event[]; nextCursor: string | null; asOfBlock: number }>(
        `/v1/events?limit=7&${query}${cursor && `&cursor=${cursor}`}`,
      );
      events.push(...body.events);
      if (!body.nextCursor) return { events, asOfBlock: body.asOfBlock };
      cursor = body.nextCursor;
    }
  };
  const latest = await walk('finality=latest');
  assert.deepEqual(latest.events.map(keyOf).sort(), await storedEvents());

  const finalized = await walk('finality=finalized');
  assert.deepEqual(
    finalized.events.map(keyOf),
    latest.events.filter((e) => e.blockNumber <= finalized.asOfBlock).map(keyOf),
  );
  assert.ok(finalized.events.length < latest.events.length);

  const staked = await walk('name=Staked');
  assert.deepEqual(staked.events.map(keyOf), latest.events.filter((e) => e.name === 'Staked').map(keyOf));
});

test('a page cursor into a block that was reorged away is refused', async () => {
  const { rows } = await db.query<{ key: string }>(
    `SELECT block_hash || '-' || log_index AS key FROM events ORDER BY block_number DESC, log_index DESC LIMIT 1`,
  );
  assert.equal((await get(`/v1/events?cursor=${rows[0]!.key}`)).status, 200);
  await chain.reorg(7);
  await inStep();
  assert.equal((await get(`/v1/events?cursor=${rows[0]!.key}`)).status, 409);
});

test('the stream reports removals, resumes where it stopped, and replays to the same set', async () => {
  const set = new Set(await storedEvents());
  const [account] = await chain.client.getAddresses();
  let position = String((await get<{ streamAfter: number }>(`/v1/accounts/${account}`)).body.streamAfter);
  let removed = 0;

  const readUntilInStep = async () => {
    const abort = new AbortController();
    const response = await fetch(`${API}/v1/stream`, { headers: { 'last-event-id': position }, signal: abort.signal });
    const target = String((await db.query<{ max: bigint }>('SELECT max(seq) FROM feed')).rows[0]!.max);
    let text = '';
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const messages = text.split('\n\n');
      text = messages.pop()!;
      for (const message of messages.filter((m) => m.startsWith('id:'))) {
        const [id, kind, data] = message.split('\n').map((line) => line.slice(line.indexOf(' ') + 1));
        const key = keyOf(JSON.parse(data!) as Event);
        if (kind === 'added') assert.ok(!set.has(key) && set.add(key), 'added twice');
        else assert.ok(set.delete(key), 'removed something we never had');
        if (kind === 'removed') removed++;
        position = id!;
      }
      if (position === target) break;
    }
    abort.abort();
  };

  await chain.traffic(4);
  await inStep();
  await readUntilInStep();
  await chain.reorg(6);
  await inStep();
  await readUntilInStep();

  assert.ok(removed > 0);
  assert.deepEqual([...set].sort(), await storedEvents());
});

test('shuts down promptly with a stream open and every node down', async () => {
  await stopService!();
  const dead = endpoint('dead', () => Promise.reject(new Error('down')));
  stopService = await startService(configFor(chain), [dead], silent);
  const stream = await fetch(`${API}/v1/stream`);
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const started = Date.now();
  await stopService();
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  await stream.text();
  stopService = undefined;
});

test('a stream position that was pruned gets 410 instead of a silent gap', async () => {
  await db.query('UPDATE sync_state SET feed_floor = 10');
  assert.equal((await get('/v1/stream?after=9')).status, 410);
});

test('unready when behind, and when the writer has died', async () => {
  assert.equal((await get('/readyz')).status, 200);
  await stopService!();
  // Reads only from here on: a second service whose writer can't reach any node.
  const dead = endpoint('dead', () => Promise.reject(new Error('down')));
  stopService = await startService(configFor(chain), [dead], silent);
  assert.equal((await get('/readyz')).status, 200);

  await db.query('UPDATE sync_state SET head_number = indexed_number + 6');
  assert.deepEqual(await get('/readyz'), { status: 503, body: { ready: false, problem: 'too far behind the head' } });
  await db.query(`UPDATE sync_state SET head_number = indexed_number, observed_at = now() - interval '2 minutes'`);
  assert.deepEqual(await get('/readyz'), { status: 503, body: { ready: false, problem: 'the writer has gone quiet' } });
  assert.equal((await get('/healthz')).status, 200);
});

test('every metric used by the dashboard and the alerts is one we export', async () => {
  const exported = await (await fetch(`${API}/metrics`)).text();
  assert.match(exported, new RegExp(`^indexer_indexed_block ${await chain.head()}$`, 'm'));
  for (const file of ['grafana-dashboard.json', 'alerts.yml']) {
    const text = await readFile(new URL(`../ops/${file}`, import.meta.url), 'utf8');
    for (const [name] of text.matchAll(/indexer_[a-z_]+/g)) {
      assert.match(exported, new RegExp(`^# TYPE ${name} `, 'm'), `${name} in ${file}`);
    }
  }
});

test('the event signatures in src are the ones the contracts emit', async () => {
  const emitted = new Set<string>();
  for (const name of ['DemoToken', 'StakingVault']) {
    for (const item of (await hre.artifacts.readArtifact(name)).abi as { type: string }[]) {
      if (item.type === 'event') emitted.add(toEventSelector(item as AbiEvent));
    }
  }
  for (const event of eventAbi) assert.ok(emitted.has(toEventSelector(event)), event.name);
});
