// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/proxy/Clones.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "./DepositWallet.sol";

/// @title PylExWalletFactory
/// @notice Per-user factory cloned by PylExFactory.
///         Creates and manages deterministic DepositWallet clones.
///         All withdrawals are routed to the fixed `withdrawAddress`.
contract PylExWalletFactory is Initializable {
    using Clones for address;

    /// @notice Factory owner — set once in initialize(), controls withdrawals.
    address public owner;

    /// @notice Master DepositWallet implementation used for cloning.
    address public walletImplementation;

    /// @notice Fixed destination for all withdrawn funds.
    address public withdrawAddress;

    /// @notice Optional automated sweeper; address(0) means disabled.
    address public autoSweepWallet;

    mapping(bytes32 => address) private _walletBySalt;

    // ─────────────────────────── Events ──────────────────────────

    event WalletCreated(address indexed wallet, bytes32 indexed salt);
    /// @dev `amount` is the actual value sent, not the requested amount.
    event EthWithdrawnFromWallet(address indexed wallet, uint256 amount);
    event TokenWithdrawnFromWallet(address indexed wallet, address indexed token, uint256 amount);
    event AutoSweepWalletUpdated(address indexed oldSweeper, address indexed newSweeper);

    // ─────────────────────────── Errors ──────────────────────────

    error OnlyOwner();
    error OnlyOwnerOrSweeper();
    error ZeroAddress();
    error WalletAlreadyExists(bytes32 salt);
    error WalletNotFound(bytes32 salt);
    error EmptyArray();

    // ─────────────────────────── Modifiers ───────────────────────

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    /// @dev Owner can always call sweep functions.
    ///      autoSweepWallet can call them only if it is set and msg.sender matches.
    modifier onlyOwnerOrSweeper() {
        if (msg.sender != owner) {
            if (autoSweepWallet == address(0) || msg.sender != autoSweepWallet) {
                revert OnlyOwnerOrSweeper();
            }
        }
        _;
    }

    // ─────────────────────────── Init ────────────────────────────

    constructor() {
        _disableInitializers();
    }

    /// @param _owner                Factory owner.
    /// @param _walletImplementation Master DepositWallet address.
    /// @param _withdrawAddress      Fixed withdrawal destination.
    /// @param _autoSweepWallet      Automated sweeper address (pass address(0) to disable).
    function initialize(
        address _owner,
        address _walletImplementation,
        address _withdrawAddress,
        address _autoSweepWallet
    ) external initializer {
        if (_owner == address(0) || _walletImplementation == address(0) || _withdrawAddress == address(0)) revert ZeroAddress();
        // _autoSweepWallet is intentionally not checked — it is optional

        owner = _owner;
        walletImplementation = _walletImplementation;
        withdrawAddress = _withdrawAddress;
        autoSweepWallet = _autoSweepWallet;
    }

    // ─────────────────────────── Deploy ──────────────────────────

    /// @notice Deploys a new DepositWallet clone with a deterministic address.
    /// @param salt Unique identifier for this wallet.
    function createWallet(bytes32 salt) external onlyOwnerOrSweeper returns (address walletAddress) {
        if (_walletBySalt[salt] != address(0)) revert WalletAlreadyExists(salt);

        walletAddress = walletImplementation.cloneDeterministic(salt);
        DepositWallet(payable(walletAddress)).initialize(address(this));

        _walletBySalt[salt] = walletAddress;

        emit WalletCreated(walletAddress, salt);
    }

    // ─────────────────────────── Withdraw by salt ────────────────

    /// @notice Withdraw a specific ETH amount from a single wallet.
    /// @param salt   Wallet identifier.
    /// @param amount Amount to withdraw; pass 0 to withdraw entire balance.
    function withdrawEthBySalt(bytes32 salt, uint256 amount) external onlyOwner {
        _withdrawEthFromWallet(_getWalletOrRevert(salt), amount);
    }

    /// @notice Withdraw a specific ERC20 amount from a single wallet.
    /// @param salt   Wallet identifier.
    /// @param token  ERC20 token address.
    /// @param amount Amount to withdraw; pass 0 to withdraw entire balance.
    function withdrawERC20BySalt(bytes32 salt, address token, uint256 amount) external onlyOwner {
        _withdrawTokenFromWallet(_getWalletOrRevert(salt), token, amount);
    }

    // ─────────────────────────── Sweep all ───────────────────────

    /// @notice Sweep ETH from all provided wallets to `withdrawAddress`.
    /// @param salts Array of wallet salts to sweep.
    function withdrawAllEth(bytes32[] calldata salts) external onlyOwnerOrSweeper {
        uint256 length = salts.length;
        if (length == 0) revert EmptyArray();

        for (uint256 i = 0; i < length; ) {
            address walletAddress = _getWalletOrRevert(salts[i]);

            if (walletAddress.balance > 0) {
                _withdrawEthFromWallet(walletAddress, 0);
            }

            unchecked { ++i; }
        }
    }

    /// @notice Sweep ERC20 tokens from all provided wallets to `withdrawAddress`.
    /// @param token ERC20 token address.
    /// @param salts Array of wallet salts to sweep.
    function withdrawAllERC20(address token, bytes32[] calldata salts) external onlyOwnerOrSweeper {
        if (token == address(0)) revert ZeroAddress();
        uint256 length = salts.length;
        if (length == 0) revert EmptyArray();

        for (uint256 i = 0; i < length; ) {
            address walletAddress = _getWalletOrRevert(salts[i]);

            if (DepositWallet(payable(walletAddress)).tokenBalance(token) > 0) {
                _withdrawTokenFromWallet(walletAddress, token, 0);
            }

            unchecked { ++i; }
        }
    }

    // ─────────────────────────── Admin ───────────────────────────

    /// @notice Update the automated sweeper address. Pass address(0) to disable.
    function setAutoSweepWallet(address newSweeper) external onlyOwner {
        emit AutoSweepWalletUpdated(autoSweepWallet, newSweeper);
        autoSweepWallet = newSweeper;
    }

    // ─────────────────────────── Internal ────────────────────────

    function _withdrawEthFromWallet(address walletAddress, uint256 amount) internal {
        uint256 toSend = amount == 0 ? walletAddress.balance : amount;
        DepositWallet(payable(walletAddress)).withdrawEth(withdrawAddress, amount);
        emit EthWithdrawnFromWallet(walletAddress, toSend); // ✅ logs actual amount, not 0
    }

    function _withdrawTokenFromWallet(address walletAddress, address token, uint256 amount) internal {
        uint256 toSend = amount == 0
            ? DepositWallet(payable(walletAddress)).tokenBalance(token)
            : amount;
        DepositWallet(payable(walletAddress)).withdrawToken(token, withdrawAddress, amount);
        emit TokenWithdrawnFromWallet(walletAddress, token, toSend); // ✅ logs actual amount
    }

    function _getWalletOrRevert(bytes32 salt) internal view returns (address walletAddress) {
        walletAddress = _walletBySalt[salt];
        if (walletAddress == address(0)) revert WalletNotFound(salt);
    }

    // ─────────────────────────── View ────────────────────────────

    /// @notice Computes the deterministic address of a DepositWallet clone without deploying.
    function computeWalletAddress(bytes32 salt) external view returns (address predicted) {
        predicted = walletImplementation.predictDeterministicAddress(salt, address(this));
    }

    /// @notice Returns the deployed DepositWallet address for a given salt.
    ///         Returns address(0) if not yet deployed.
    function getWalletBySalt(bytes32 salt) external view returns (address) {
        return _walletBySalt[salt];
    }
}