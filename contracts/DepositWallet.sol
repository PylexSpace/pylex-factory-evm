// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";

/// @title DepositWallet
/// @notice Minimal upgradeable deposit wallet cloned by WalletFactory.
///         Accepts ETH and ERC20 tokens; only the factory (owner) can withdraw.
contract DepositWallet is ReentrancyGuardUpgradeable {
    using SafeERC20 for IERC20;

    /// @notice The WalletFactory that controls this wallet.
    address public owner;

    // ─────────────────────────── Events ──────────────────────────

    event EthDeposited(address indexed from, uint256 amount);
    /// @dev `amount` reflects the actual delta — correct for fee-on-transfer tokens.
    event TokenDeposited(address indexed from, address indexed token, uint256 amount);

    // ─────────────────────────── Errors ──────────────────────────

    error OnlyOwner();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientBalance();
    error EthTransferFailed();

    // ─────────────────────────── Modifiers ───────────────────────

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    // ─────────────────────────── Init ────────────────────────────

    constructor() {
        _disableInitializers();
    }

    /// @param _owner Address of the controlling WalletFactory.
    function initialize(address _owner) external initializer {
        if (_owner == address(0)) revert ZeroAddress();
        __ReentrancyGuard_init();
        owner = _owner;
    }

    // ─────────────────────────── Receive ETH ─────────────────────

    receive() external payable {
        if (msg.value == 0) revert ZeroAmount();
        emit EthDeposited(msg.sender, msg.value);
    }

    // ─────────────────────────── Deposit ─────────────────────────

    /// @notice Pull ERC20 tokens from the caller into this wallet.
    /// @dev    Caller must approve this contract first.
    ///         Tracks actual balance delta to handle fee-on-transfer tokens correctly.
    /// @param token  ERC20 token address.
    /// @param amount Amount to transfer (must be > 0).
    function depositToken(address token, uint256 amount) external nonReentrant {
        if (token == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        uint256 balanceBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 deposited = IERC20(token).balanceOf(address(this)) - balanceBefore;

        emit TokenDeposited(msg.sender, token, deposited);
    }

    // ─────────────────────────── Withdraw ────────────────────────

    /// @notice Withdraw ETH to a specified address.
    /// @param to     Recipient address.
    /// @param amount Amount to send; pass 0 to withdraw the entire balance.
    function withdrawEth(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 balance = address(this).balance;
        uint256 toSend = amount == 0 ? balance : amount;
        if (toSend == 0 || toSend > balance) revert InsufficientBalance();

        (bool success, ) = to.call{value: toSend}("");
        if (!success) revert EthTransferFailed();
    }

    /// @notice Withdraw ERC20 tokens to a specified address.
    /// @param token  ERC20 token address.
    /// @param to     Recipient address.
    /// @param amount Amount to send; pass 0 to withdraw the entire balance.
    function withdrawToken(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(0) || to == address(0)) revert ZeroAddress();

        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 toSend = amount == 0 ? balance : amount;
        if (toSend == 0 || toSend > balance) revert InsufficientBalance(); // ✅ single unified check

        IERC20(token).safeTransfer(to, toSend);
    }

    // ─────────────────────────── View ────────────────────────────

    /// @notice Returns the ETH balance of this wallet.
    function ethBalance() external view returns (uint256) {
        return address(this).balance;
    }

    /// @notice Returns the ERC20 token balance of this wallet.
    function tokenBalance(address token) external view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }
}