import { Counter, Gauge, Registry } from 'prom-client';
import type { Reader } from './reader.ts';

export type Metrics = ReturnType<typeof createMetrics>;

export function createMetrics(reader: Reader) {
  const registry = new Registry();
  const registers = [registry];
  const gauge = (name: string, help: string) => new Gauge({ name, help, registers });

  const head = gauge('indexer_head_block', 'Newest block the node has shown us');
  const indexed = gauge('indexer_indexed_block', 'Last block fully applied');
  const finalized = gauge('indexer_finalized_block', 'Last block that will not be rolled back');
  const lag = gauge('indexer_lag_blocks', 'Blocks between the head and the last indexed one');
  const headAge = gauge('indexer_head_age_seconds', 'Age of the newest block the node has shown us');
  const silence = gauge('indexer_silence_seconds', 'Time since the writer last committed anything');
  const reorgs = new Counter({
    name: 'indexer_reorgs_total',
    help: 'Reorgs rolled back since this database was created',
    registers,
  });
  const rpcErrors = new Counter({
    name: 'indexer_rpc_errors_total',
    help: 'Failed attempts per endpoint',
    labelNames: ['endpoint'],
    registers,
  });

  /** Read from the database on every scrape, so a standby reports the same numbers as the writer. */
  async function render(): Promise<string> {
    const status = await reader.status();
    head.set(Number(status.head_number));
    indexed.set(Number(status.indexed_number));
    finalized.set(Number(status.finalized_number));
    lag.set(Number(status.head_number - status.indexed_number));
    if (status.head_time) headAge.set((Date.now() - status.head_time.getTime()) / 1000);
    if (status.observed_at) silence.set((Date.now() - status.observed_at.getTime()) / 1000);
    reorgs.reset();
    reorgs.inc(Number(status.reorgs));
    return registry.metrics();
  }

  return { render, rpcErrors, contentType: registry.contentType };
}
