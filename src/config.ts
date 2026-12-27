import { getAddress, type Address } from 'viem';

export interface Config {
  databaseUrl: string;
  /** Set by hand and checked against every endpoint: failing over to the wrong network is silent. */
  chainId: number;
  rpcUrls: string[];
  wsUrl: string | undefined;
  host: string;
  port: number;
  token: Address;
  vault: Address;
  startBlock: bigint;
  /** Blocks on top before a reader asking for `confirmed` sees an event. */
  confirmations: bigint;
  /** Undefined means the node's own `finalized` tag decides. */
  finalityDepth: bigint | undefined;
  maxBlockRange: bigint;
  pollMs: number;
  maxLagBlocks: bigint;
  maxSilenceMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const integer = (name: string, fallback: number, min = 0) => {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be a whole number >= ${min}`);
    return value;
  };

  return {
    databaseUrl: required('DATABASE_URL'),
    chainId: integer('CHAIN_ID', 0, 1),
    rpcUrls: required('RPC_URLS')
      .split(',')
      .map((url) => url.trim()),
    wsUrl: env.WS_URL || undefined,
    // The API has no authentication, so it isn't on the network unless asked.
    host: env.HOST || '127.0.0.1',
    port: integer('PORT', 4100),
    token: getAddress(required('TOKEN_ADDRESS')),
    vault: getAddress(required('VAULT_ADDRESS')),
    startBlock: BigInt(integer('START_BLOCK', 0)),
    confirmations: BigInt(integer('CONFIRMATIONS', 12)),
    finalityDepth: env.FINALITY_DEPTH ? BigInt(integer('FINALITY_DEPTH', 64, 1)) : undefined,
    maxBlockRange: BigInt(integer('MAX_BLOCK_RANGE', 2000, 1)),
    pollMs: integer('POLL_MS', 2000, 1),
    maxLagBlocks: BigInt(integer('MAX_LAG_BLOCKS', 20)),
    maxSilenceMs: integer('MAX_SILENCE_MS', 60_000, 1),
  };
}
