// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title Harbor Token, a fictional ERC-20 for the indexer to follow
/// @notice Fixed supply, minted once to the deployer. Anyone can burn their own.
contract DemoToken is ERC20Burnable {
    constructor(uint256 supply) ERC20("Harbor Token", "HRBR") {
        _mint(msg.sender, supply);
    }
}
