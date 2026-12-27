import { setTimeout } from 'node:timers/promises';
import { createPublicClient, http, type PublicClient } from 'viem';
import type { Logger } from './log.ts';

export interface Endpoint {
  name: string;
  client: PublicClient;
}

/** The chain replaced a block we already told readers was final. Retrying can't fix that. */
export class DeepReorgError extends Error {}

/** Every attempt failed. The caller waits and tries again; nothing was written. */
export class RpcUnavailableError extends Error {}

export function httpEndpoints(urls: string[]): Endpoint[] {
  return urls.map((url) => ({
    // Host only. Provider URLs carry the API key in the path and this ends up in logs and metrics.
    name: new URL(url).host,
    client: createPublicClient({
      transport: http(url, { retryCount: 0, timeout: 10_000, batch: { batchSize: 100 } }),
    }),
  }));
}

export interface RpcOptions {
  attempts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  onError?: (endpoint: string) => void;
  /** Cuts a backoff short on shutdown. */
  signal?: AbortSignal;
}

/**
 * Runs a piece of work against one endpoint from start to finish. Two nodes can disagree about the
 * head, so a header from one and logs from another prove nothing about each other. On failure the
 * whole piece is redone on the next endpoint that isn't resting.
 */
export class Rpc {
  private readonly endpoints: (Endpoint & { failures: number; restUntil: number; chainChecked: boolean })[];
  private readonly chainId: number;
  private readonly log: Logger;
  private readonly options: RpcOptions;

  constructor(endpoints: Endpoint[], chainId: number, log: Logger, options: RpcOptions = {}) {
    this.endpoints = endpoints.map((e) => ({ ...e, failures: 0, restUntil: 0, chainChecked: false }));
    this.chainId = chainId;
    this.log = log;
    this.options = options;
  }

  async run<T>(work: (client: PublicClient) => Promise<T>): Promise<T> {
    const { attempts = 6, backoffMs = 250, maxBackoffMs = 15_000, onError, signal } = this.options;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const now = Date.now();
      // First in the list wins while it's healthy, so put the endpoint you pay for first.
      const endpoint =
        this.endpoints.find((e) => e.restUntil <= now) ??
        this.endpoints.reduce((a, b) => (a.restUntil <= b.restUntil ? a : b));
      if (endpoint.restUntil > now) await sleep(endpoint.restUntil - now, signal);
      if (signal?.aborted) throw new RpcUnavailableError('shutting down');

      try {
        if (!endpoint.chainChecked) {
          const actual = await endpoint.client.getChainId();
          if (actual !== this.chainId) throw new Error(`serves chain ${actual}, expected ${this.chainId}`);
          endpoint.chainChecked = true;
        }
        const result = await work(endpoint.client);
        endpoint.failures = 0;
        return result;
      } catch (error) {
        if (error instanceof DeepReorgError) throw error;
        lastError = error;
        const ceiling = Math.min(maxBackoffMs, backoffMs * 2 ** endpoint.failures++);
        endpoint.restUntil = Date.now() + ceiling * (0.5 + Math.random() / 2);
        onError?.(endpoint.name);
        this.log.warn({ endpoint: endpoint.name, error: shortMessage(error) }, 'rpc attempt failed');
      }
    }
    throw new RpcUnavailableError(`gave up after ${attempts} attempts: ${shortMessage(lastError)}`);
  }
}

/** viem's full message includes the URL, and the URL has the API key in it. */
export function shortMessage(error: unknown): string {
  if (error instanceof Error && 'shortMessage' in error) {
    const { shortMessage, details } = error as { shortMessage?: string; details?: string };
    return [shortMessage, details].filter(Boolean).join(' ');
  }
  return error instanceof Error ? error.message : String(error);
}

/** Resolves early, without throwing, when `signal` aborts. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  setTimeout(ms, undefined, signal && { signal }).catch(() => {});
