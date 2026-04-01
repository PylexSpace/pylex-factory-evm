// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/proxy/Clones.sol";
import "./PylExWalletFactory.sol";
import "./DepositWallet.sol";

/// @title PylExFactory
/// @notice Root factory deployed at the same address across all chains via CREATE2.
///         Deploys master implementations once in the constructor, then clones
///         a per-user WalletFactory deterministically so every address is
///         identical on every EVM-compatible chain.
///
contract PylExFactory {
    using Clones for address;

    /// @notice Master implementation for WalletFactory clones.
    address public immutable factoryImplementation;

    /// @notice Master implementation for DepositWallet clones.
    address public immutable walletImplementation;

    /// @notice Maps owner address to their deployed WalletFactory clone.
    mapping(address => address) private walletFactories;

    // ─────────────────────────── Events ──────────────────────────

    event WalletFactoryCreated(address indexed owner, address indexed factory);

    // ─────────────────────────── Errors ──────────────────────────

    error AlreadyHasFactory(address owner);
    error ZeroAddress();

    // ─────────────────────────── Constructor ─────────────────────

    constructor() {
        // Deploy master contracts via CREATE2 with fixed salts.
        // Using CREATE2 ensures identical master addresses on every chain,
        // which in turn guarantees identical clone addresses for the same owner.
        walletImplementation  = _deploy(type(DepositWallet).creationCode, bytes32(0));
        factoryImplementation = _deploy(type(PylExWalletFactory).creationCode, bytes32(uint256(1)));
    }

    // ─────────────────────────── External ────────────────────────

    /// @notice Deploys a WalletFactory clone for the caller.
    /// @dev    Salt is derived from msg.sender, so the resulting address is
    ///         identical on every chain where PylExFactory is at the same address.
    /// @param _withdrawAddress Fixed address that receives all withdrawn funds.
    /// @param _autoSweepWallet Optional automated sweeper address (pass address(0) to disable).
    function createWalletFactory(
        address _withdrawAddress,
        address _autoSweepWallet
    ) external returns (address factoryAddress) {
        if (walletFactories[msg.sender] != address(0)) revert AlreadyHasFactory(msg.sender);
        if (_withdrawAddress == address(0)) revert ZeroAddress();

        bytes32 salt = keccak256(abi.encodePacked(msg.sender));

        factoryAddress = factoryImplementation.cloneDeterministic(salt);
        PylExWalletFactory(factoryAddress).initialize(
            msg.sender,
            walletImplementation,
            _withdrawAddress,
            _autoSweepWallet
        );

        walletFactories[msg.sender] = factoryAddress;
        emit WalletFactoryCreated(msg.sender, factoryAddress);
    }

    // ─────────────────────────── View ────────────────────────────

    /// @notice Returns the deployed WalletFactory address for a given owner.
    ///         Returns address(0) if no factory has been created yet.
    function getWalletFactory(address _owner) external view returns (address) {
        return walletFactories[_owner];
    }

    /// @notice Computes the deterministic WalletFactory address for a given owner
    ///         without deploying. Useful for pre-funding or whitelisting.
    function computeWalletFactoryAddress(address _owner) external view returns (address) {
        bytes32 salt = keccak256(abi.encodePacked(_owner));
        return factoryImplementation.predictDeterministicAddress(salt, address(this));
    }

    // ─────────────────────────── Private ─────────────────────────

    /// @dev Deploys a contract via CREATE2. Reverts if deployment fails.
    function _deploy(bytes memory bytecode, bytes32 salt) private returns (address addr) {
        assembly {
            addr := create2(0, add(bytecode, 0x20), mload(bytecode), salt)
        }
        require(addr != address(0), "CREATE2 failed");
    }
}