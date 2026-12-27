import { parseAbi, zeroAddress, type Hex } from 'viem';

export const eventAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Staked(address indexed account, uint256 amount)',
  'event UnstakeRequested(address indexed account, uint256 amount, uint64 unlockAt)',
  'event Withdrawn(address indexed account, uint256 amount)',
]);

export const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
]);

export const vaultAbi = parseAbi([
  'function positions(address) view returns (uint256 staked, uint256 pending, uint64 unlockAt)',
  'function totalStaked() view returns (uint256)',
  'function totalPending() view returns (uint256)',
]);

export interface ChainEvent {
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  txHash: Hex;
  contract: string;
  name: string;
  /** Addresses in lower case, integers as decimal strings, so it survives JSON. */
  args: Record<string, string>;
}

export type Book = 'token' | 'supply' | 'staked' | 'pending';

export interface Change {
  book: Book;
  account: string;
  delta: bigint;
}

/** What an event does to balances. To follow another contract, add its events above and its cases here. */
export function changesFor({ name, args }: Pick<ChainEvent, 'name' | 'args'>): Change[] {
  const account = args.account!;
  switch (name) {
    case 'Transfer': {
      // Minting and burning go through the zero address. That side is booked as supply.
      const { from, to, value } = args as { from: string; to: string; value: string };
      const amount = BigInt(value);
      return [
        from === zeroAddress
          ? { book: 'supply', account: zeroAddress, delta: amount }
          : { book: 'token', account: from, delta: -amount },
        to === zeroAddress
          ? { book: 'supply', account: zeroAddress, delta: -amount }
          : { book: 'token', account: to, delta: amount },
      ];
    }
    case 'Staked':
      return [{ book: 'staked', account, delta: BigInt(args.amount!) }];
    case 'UnstakeRequested':
      return [
        { book: 'staked', account, delta: -BigInt(args.amount!) },
        { book: 'pending', account, delta: BigInt(args.amount!) },
      ];
    case 'Withdrawn':
      return [{ book: 'pending', account, delta: -BigInt(args.amount!) }];
    default:
      throw new Error(`no projection for event ${name}`);
  }
}
