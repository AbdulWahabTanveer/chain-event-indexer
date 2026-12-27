import { defineConfig } from 'hardhat/config';

export default defineConfig({
  solidity: {
    version: '0.8.34',
    settings: { optimizer: { enabled: true, runs: 200 } },
  },
  test: {
    solidity: { fuzz: { runs: 256 }, invariant: { runs: 64, depth: 100, failOnRevert: true } },
  },
});
