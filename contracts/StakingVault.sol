// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Stake a token, take it back after a cooldown
/// @notice No owner, no pause, no rewards. Staked tokens can only go back to the account that staked them.
/// @dev The token must move exactly the amount asked for. Fee-on-transfer and rebasing tokens would
/// leave the vault owing more than it holds.
contract StakingVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Position {
        uint256 staked;
        uint256 pending;
        uint64 unlockAt;
    }

    IERC20 public immutable token;
    uint64 public immutable cooldown;

    /// @notice Sum of every account's `staked`.
    uint256 public totalStaked;
    /// @notice Sum of every account's `pending`.
    uint256 public totalPending;
    mapping(address account => Position) public positions;

    event Staked(address indexed account, uint256 amount);
    event UnstakeRequested(address indexed account, uint256 amount, uint64 unlockAt);
    event Withdrawn(address indexed account, uint256 amount);

    error ZeroAmount();
    error NotEnoughStaked(uint256 requested, uint256 staked);
    error NothingToWithdraw();
    error StillLocked(uint64 unlockAt);

    constructor(IERC20 token_, uint64 cooldown_) {
        token = token_;
        cooldown = cooldown_;
    }

    /// @notice Moves `amount` from the caller into their stake. Needs an allowance first.
    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        positions[msg.sender].staked += amount;
        totalStaked += amount;
        emit Staked(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Starts the cooldown on `amount`. Asking again restarts it for everything still pending.
    function requestUnstake(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        Position storage position = positions[msg.sender];
        uint256 staked = position.staked;
        if (amount > staked) revert NotEnoughStaked(amount, staked);
        uint64 unlockAt = uint64(block.timestamp) + cooldown;

        position.staked = staked - amount;
        position.pending += amount;
        position.unlockAt = unlockAt;
        totalStaked -= amount;
        totalPending += amount;
        emit UnstakeRequested(msg.sender, amount, unlockAt);
    }

    /// @notice Pays out everything pending once the cooldown is over.
    function withdraw() external nonReentrant {
        Position storage position = positions[msg.sender];
        uint256 amount = position.pending;
        if (amount == 0) revert NothingToWithdraw();
        if (block.timestamp < position.unlockAt) revert StillLocked(position.unlockAt);

        position.pending = 0;
        position.unlockAt = 0;
        totalPending -= amount;
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }
}
