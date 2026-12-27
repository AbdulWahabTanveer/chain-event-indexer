import hre from 'hardhat';
import {
  createTestClient,
  createWalletClient,
  http,
  parseEther,
  publicActions,
  walletActions,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { hardhat } from 'viem/chains';
import { CHAIN_PORT, CHAIN_URL } from './chain-url.ts';

const token = await hre.artifacts.readArtifact('DemoToken');
const vault = await hre.artifacts.readArtifact('StakingVault');
const tokenAbi = token.abi as Abi;
const vaultAbi = vault.abi as Abi;

const makeClient = () =>
  createTestClient({ chain: hardhat, mode: 'hardhat', transport: http(CHAIN_URL), pollingInterval: 20 })
    .extend(publicActions)
    .extend(walletActions);

/** Repeatable randomness (mulberry32), so a failing run can be replayed from its seed. */
export function seededRandom(seed: number): (below: number) => number {
  return (below) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * below);
  };
}

/**
 * A Hardhat node with the demo contracts on it, real transactions, and real reorgs: go back to an
 * earlier snapshot and mine something else. The accounts are Hardhat's well-known test accounts,
 * unlocked in the node, so there are no keys in this repo.
 */
export class DevChain {
  readonly client = makeClient();
  token!: Address;
  vault!: Address;
  private accounts: Address[] = [];
  private readonly snapshots = new Map<bigint, Hex>();
  private deployed!: Hex;
  private random: (below: number) => number;
  private readonly server: { close(): Promise<void> };

  private constructor(server: { close(): Promise<void> }, seed: number) {
    this.server = server;
    this.random = seededRandom(seed);
  }

  static async start(seed = 1): Promise<DevChain> {
    const server = await hre.network.createServer({ override: { chainId: hardhat.id } }, '127.0.0.1', CHAIN_PORT);
    await server.listen();
    const chain = new DevChain(server, seed);
    await chain.deploy();
    return chain;
  }

  stop = () => this.server.close();

  private async deploy(): Promise<void> {
    this.accounts = (await this.client.getAddresses()).slice(0, 6);
    const [owner] = this.accounts as [Address];
    const wallet = createWalletClient({ account: owner, chain: hardhat, transport: http(CHAIN_URL) });
    const deployed = async (hash: Hex) => (await this.client.waitForTransactionReceipt({ hash })).contractAddress!;
    this.token = await deployed(
      await wallet.deployContract({ abi: tokenAbi, bytecode: token.bytecode as Hex, args: [parseEther('1000000')] }),
    );
    this.vault = await deployed(
      await wallet.deployContract({ abi: vaultAbi, bytecode: vault.bytecode as Hex, args: [this.token, 60n] }),
    );
    await this.client.setAutomine(false);
    for (const account of this.accounts) {
      await this.send(account, this.token, tokenAbi, 'approve', [this.vault, 2n ** 256n - 1n]);
      if (account !== owner) await this.send(owner, this.token, tokenAbi, 'transfer', [account, parseEther('1000')]);
    }
    await this.mine();
    this.deployed = await this.client.snapshot();
  }

  /** Back to just after deployment, with a new random sequence. */
  async reset(seed: number): Promise<void> {
    await this.client.revert({ id: this.deployed });
    this.deployed = await this.client.snapshot();
    this.random = seededRandom(seed);
    this.snapshots.clear();
    this.snapshots.set(await this.head(), await this.client.snapshot());
  }

  /** Mines blocks with up to three random actions each. Some revert, as they do in real life. */
  async traffic(blocks: number): Promise<void> {
    for (let i = 0; i < blocks; i++) {
      for (let n = this.random(4); n > 0; n--) await this.randomAction();
      await this.mine();
    }
  }

  /** Replaces the last `depth` blocks with `replacement` new ones. */
  async reorg(depth: number, replacement = depth + 1): Promise<void> {
    const target = (await this.head()) - BigInt(depth);
    const snapshot = this.snapshots.get(target);
    if (!snapshot) throw new Error(`no snapshot at ${target}`);
    await this.client.revert({ id: snapshot });
    this.snapshots.set(target, await this.client.snapshot());
    // Otherwise an empty block in the same second would come out with the hash it had before.
    await this.client.increaseTime({ seconds: 7 });
    await this.traffic(replacement);
  }

  head = () => this.client.getBlockNumber({ cacheTime: 0 });

  private async mine(): Promise<void> {
    await this.client.mine({ blocks: 1 });
    this.snapshots.set(await this.head(), await this.client.snapshot());
  }

  private async randomAction(): Promise<void> {
    const pick = <T>(from: T[]) => from[this.random(from.length)]!;
    const account = pick(this.accounts);
    const amount = parseEther(String(1 + this.random(20))) + BigInt(this.random(1000));
    switch (this.random(6)) {
      case 0:
        return this.send(account, this.token, tokenAbi, 'transfer', [pick(this.accounts), amount]);
      case 1:
        return this.send(account, this.token, tokenAbi, 'burn', [amount]);
      case 2:
      case 3:
        return this.send(account, this.vault, vaultAbi, 'stake', [amount]);
      case 4:
        return this.send(account, this.vault, vaultAbi, 'requestUnstake', [amount / 2n]);
      default:
        await this.client.increaseTime({ seconds: 61 });
        return this.send(account, this.vault, vaultAbi, 'withdraw', []);
    }
  }

  private async send(account: Address, address: Address, abi: Abi, functionName: string, args: unknown[]) {
    // A fixed gas limit skips estimation, which would refuse the ones that are going to revert.
    await this.client.writeContract({ account, address, abi, functionName, args, gas: 300_000n });
  }
}
