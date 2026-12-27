import type { PublicClient } from 'viem';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { eventAbi, tokenAbi, vaultAbi } from './events.ts';
import { balancesAt } from './reader.ts';

type Contracts = Pick<Config, 'token' | 'vault'>;

export interface Mismatch {
  what: string;
  database: bigint;
  contract: bigint;
}

/**
 * Asks the contract for every number we derived, at one block. The totals matter most: an account
 * we never heard of can't be checked by name, but it still makes a total wrong.
 */
export async function reconcile(
  db: Db,
  client: PublicClient,
  chainId: number,
  { token, vault }: Contracts,
  block: bigint,
): Promise<{ checked: number; mismatches: Mismatch[] }> {
  const ours = await balancesAt(db, chainId, block);
  const at = { blockNumber: block };
  const checks: { what: string; database: bigint; contract: bigint }[] = [];

  const sum = (book: string) =>
    [...ours].reduce((total, [key, n]) => (key.startsWith(`${book}:`) ? total + n : total), 0n);
  const [supply, totalStaked, totalPending] = await Promise.all([
    client.readContract({ address: token, abi: tokenAbi, functionName: 'totalSupply', ...at }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: 'totalStaked', ...at }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: 'totalPending', ...at }),
  ]);
  checks.push(
    { what: 'total supply', database: sum('supply'), contract: supply },
    { what: 'sum of token balances', database: sum('token'), contract: supply },
    { what: 'total staked', database: sum('staked'), contract: totalStaked },
    { what: 'total pending', database: sum('pending'), contract: totalPending },
  );

  const accounts = [...new Set([...ours.keys()].map((key) => key.split(':')[1]!))];
  for (let i = 0; i < accounts.length; i += 50) {
    await Promise.all(
      accounts.slice(i, i + 50).map(async (account) => {
        const address = account as `0x${string}`;
        const [balance, [staked, pending]] = await Promise.all([
          client.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [address], ...at }),
          client.readContract({ address: vault, abi: vaultAbi, functionName: 'positions', args: [address], ...at }),
        ]);
        for (const [book, contract] of Object.entries({ token: balance, staked, pending })) {
          checks.push({ what: `${book} of ${account}`, database: ours.get(`${book}:${account}`) ?? 0n, contract });
        }
      }),
    );
  }
  return { checked: checks.length, mismatches: checks.filter((c) => c.database !== c.contract) };
}

/** Fetches the logs again, ideally from a different provider, and compares them one by one. */
export async function findGaps(
  db: Db,
  client: PublicClient,
  chainId: number,
  { token, vault }: Contracts,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<{ checked: number; missing: string[]; extra: string[] }> {
  let checked = 0;
  const missing: string[] = [];
  const extra: string[] = [];
  const pages = client.iterateLogs({ address: [token, vault], events: eventAbi, strict: true, fromBlock, toBlock });
  for await (const page of pages) {
    const { rows } = await db.query<{ key: string }>(
      `SELECT block_number || ':' || block_hash || ':' || log_index AS key FROM events
       WHERE chain_id = $1 AND block_number BETWEEN $2 AND $3`,
      [chainId, page.fromBlock, page.toBlock],
    );
    const ours = new Set(rows.map((row) => row.key));
    const theirs = new Set(page.logs.map((log) => `${log.blockNumber}:${log.blockHash}:${log.logIndex}`));
    checked += theirs.size;
    missing.push(...[...theirs].filter((key) => !ours.has(key)));
    extra.push(...[...ours].filter((key) => !theirs.has(key)));
  }
  return { checked, missing, extra };
}
