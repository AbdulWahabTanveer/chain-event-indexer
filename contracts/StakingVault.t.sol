// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {DemoToken} from "./DemoToken.sol";
import {StakingVault} from "./StakingVault.sol";

contract StakingVaultTest is Test {
    uint64 constant COOLDOWN = 1 days;
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);

    DemoToken token;
    StakingVault vault;

    function setUp() public {
        token = new DemoToken(1_000_000e18);
        vault = new StakingVault(token, COOLDOWN);
        token.transfer(ALICE, 1_000e18);
        vm.prank(ALICE);
        token.approve(address(vault), type(uint256).max);
    }

    function test_StakeMovesTokensAndEmits() public {
        vm.expectEmit(address(vault));
        emit StakingVault.Staked(ALICE, 10e18);
        vm.prank(ALICE);
        vault.stake(10e18);

        _assertPosition(ALICE, 10e18, 0, 0);
        assertEq(vault.totalStaked(), 10e18);
        assertEq(token.balanceOf(address(vault)), 10e18);
    }

    function test_RequestUnstakeStartsCooldownAndEmits() public {
        uint64 unlockAt = uint64(block.timestamp) + COOLDOWN;
        vm.startPrank(ALICE);
        vault.stake(10e18);
        vm.expectEmit(address(vault));
        emit StakingVault.UnstakeRequested(ALICE, 4e18, unlockAt);
        vault.requestUnstake(4e18);

        _assertPosition(ALICE, 6e18, 4e18, unlockAt);
        assertEq(vault.totalStaked(), 6e18);
        assertEq(vault.totalPending(), 4e18);
    }

    function test_SecondRequestRestartsCooldownForAllPending() public {
        vm.startPrank(ALICE);
        vault.stake(10e18);
        vault.requestUnstake(4e18);
        vm.warp(block.timestamp + COOLDOWN - 1);
        vault.requestUnstake(1e18);
        _assertPosition(ALICE, 5e18, 5e18, uint64(block.timestamp) + COOLDOWN);
    }

    function test_WithdrawPaysAtTheExactUnlockSecond() public {
        vm.startPrank(ALICE);
        vault.stake(10e18);
        vault.requestUnstake(4e18);
        uint64 unlockAt = uint64(block.timestamp) + COOLDOWN;

        vm.warp(unlockAt - 1);
        vm.expectRevert(abi.encodeWithSelector(StakingVault.StillLocked.selector, unlockAt));
        vault.withdraw();

        vm.warp(unlockAt);
        vm.expectEmit(address(vault));
        emit StakingVault.Withdrawn(ALICE, 4e18);
        vault.withdraw();

        _assertPosition(ALICE, 6e18, 0, 0);
        assertEq(vault.totalPending(), 0);
        assertEq(token.balanceOf(ALICE), 994e18);
    }

    function test_RevertsOnZeroAmounts() public {
        vm.expectRevert(StakingVault.ZeroAmount.selector);
        vault.stake(0);
        vm.expectRevert(StakingVault.ZeroAmount.selector);
        vault.requestUnstake(0);
        vm.expectRevert(StakingVault.NothingToWithdraw.selector);
        vault.withdraw();
    }

    function test_CannotUnstakeMoreThanOwnStake() public {
        vm.prank(ALICE);
        vault.stake(10e18);
        vm.expectRevert(abi.encodeWithSelector(StakingVault.NotEnoughStaked.selector, 1, 0));
        vm.prank(BOB);
        vault.requestUnstake(1);
    }

    function test_StakeWithoutAllowanceReverts() public {
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(vault), 0, 1));
        vm.prank(BOB);
        vault.stake(1);
    }

    function test_ReenteringWithdrawReverts() public {
        ReentrantToken evil = new ReentrantToken();
        StakingVault target = new StakingVault(evil, 0);
        evil.attack(target);
        target.stake(2e18);
        target.requestUnstake(1e18);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        target.withdraw();
    }

    function testFuzz_FullRoundTripReturnsEveryToken(uint256 amount, uint256 part) public {
        amount = bound(amount, 1, 1_000e18);
        part = bound(part, 1, amount);
        vm.startPrank(ALICE);
        vault.stake(amount);
        vault.requestUnstake(part);
        if (part < amount) vault.requestUnstake(amount - part);
        vm.warp(block.timestamp + COOLDOWN);
        vault.withdraw();
        assertEq(token.balanceOf(ALICE), 1_000e18);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function _assertPosition(address account, uint256 staked, uint256 pending, uint64 unlockAt) internal view {
        (uint256 s, uint256 p, uint64 u) = vault.positions(account);
        assertEq(s, staked);
        assertEq(p, pending);
        assertEq(u, unlockAt);
    }
}

/// Calls back into the vault while the vault is paying out.
contract ReentrantToken is ERC20 {
    StakingVault private target;

    constructor() ERC20("Evil", "EVL") {
        _mint(msg.sender, 100e18);
    }

    function attack(StakingVault vault) external {
        target = vault;
        _approve(msg.sender, address(vault), type(uint256).max);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (address(target) != address(0) && from == address(target)) target.withdraw();
    }
}

contract VaultHandler is Test {
    DemoToken public immutable token;
    StakingVault public immutable vault;
    address[3] public actors = [address(0x1001), address(0x1002), address(0x1003)];

    constructor(DemoToken token_, StakingVault vault_) {
        token = token_;
        vault = vault_;
        for (uint256 i = 0; i < actors.length; i++) {
            vm.prank(actors[i]);
            token.approve(address(vault), type(uint256).max);
        }
    }

    function stake(uint256 who, uint256 amount) external {
        address actor = actors[who % 3];
        uint256 balance = token.balanceOf(actor);
        if (balance == 0) return;
        vm.prank(actor);
        vault.stake(bound(amount, 1, balance));
    }

    function requestUnstake(uint256 who, uint256 amount) external {
        address actor = actors[who % 3];
        (uint256 staked, , ) = vault.positions(actor);
        if (staked == 0) return;
        vm.prank(actor);
        vault.requestUnstake(bound(amount, 1, staked));
    }

    function withdraw(uint256 who) external {
        address actor = actors[who % 3];
        (, uint256 pending, uint64 unlockAt) = vault.positions(actor);
        if (pending == 0) return;
        if (block.timestamp < unlockAt) vm.warp(unlockAt);
        vm.prank(actor);
        vault.withdraw();
    }

    function donate(uint256 who, uint256 amount) external {
        address actor = actors[who % 3];
        amount = bound(amount, 0, token.balanceOf(actor) / 10);
        vm.prank(actor);
        token.transfer(address(vault), amount);
    }
}

contract StakingVaultInvariantTest is Test {
    DemoToken token;
    StakingVault vault;
    VaultHandler handler;

    function setUp() public {
        token = new DemoToken(3_000e18);
        vault = new StakingVault(token, 1 hours);
        handler = new VaultHandler(token, vault);
        for (uint256 i = 0; i < 3; i++) {
            token.transfer(handler.actors(i), 1_000e18);
        }
        targetContract(address(handler));
    }

    function invariant_VaultHoldsAtLeastWhatItOwes() public view {
        assertGe(token.balanceOf(address(vault)), vault.totalStaked() + vault.totalPending());
    }

    function invariant_TotalsAreTheSumOfPositions() public view {
        uint256 staked;
        uint256 pending;
        for (uint256 i = 0; i < 3; i++) {
            (uint256 s, uint256 p, ) = vault.positions(handler.actors(i));
            staked += s;
            pending += p;
        }
        assertEq(staked, vault.totalStaked());
        assertEq(pending, vault.totalPending());
    }

    /// Everyone leaves at once and nobody is left unpaid.
    function afterInvariant() public {
        for (uint256 i = 0; i < 3; i++) {
            handler.requestUnstake(i, type(uint256).max);
            handler.withdraw(i);
        }
        assertEq(vault.totalStaked() + vault.totalPending(), 0);
    }
}
