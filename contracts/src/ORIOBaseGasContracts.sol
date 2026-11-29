// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {ORIOTreasuryPaymasterCore} from "./ORIOTreasuryPaymaster.sol";
import {ORIORecoverableGasAccountCore} from "./ORIORecoverableGasAccount.sol";
import {ORIOGovernanceTimelock} from "./ORIOGovernanceTimelock.sol";

library ORIOBaseGasNetwork {
    address internal constant ENTRY_POINT = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;
    error InvalidBaseGasBinding();

    function validateEntryPoint(bytes32 expectedCodeHash) internal view returns (IEntryPoint) {
        if (block.chainid != 8453 || ENTRY_POINT.code.length == 0 || ENTRY_POINT.codehash != expectedCodeHash)
            revert InvalidBaseGasBinding();
        return IEntryPoint(ENTRY_POINT);
    }

    function validatePaymaster(address paymaster, bytes32 entryCodeHash, bytes32 paymasterCodeHash) internal view {
        if (paymaster.code.length == 0 || paymaster.codehash != paymasterCodeHash
            || address(ORIOBaseTreasuryPaymaster(payable(paymaster)).entryPoint()) != ENTRY_POINT
            || ORIOBaseTreasuryPaymaster(payable(paymaster)).entryPointCodeHash() != entryCodeHash)
            revert InvalidBaseGasBinding();
    }
}

/// @notice Base-only candidate. Starts disabled, with no reserved signer or deposit.
contract ORIOBaseTreasuryPaymaster is ORIOTreasuryPaymasterCore {
    bytes32 public immutable entryPointCodeHash;

    constructor(bytes32 expectedEntryPointCodeHash, ORIOGovernanceTimelock governance)
        ORIOTreasuryPaymasterCore(ORIOBaseGasNetwork.validateEntryPoint(expectedEntryPointCodeHash), governance)
    {
        entryPointCodeHash = expectedEntryPointCodeHash;
    }
}

contract ORIOBaseRecoverableGasAccount is ORIORecoverableGasAccountCore {
    uint256 public constant RECOVERY_RELAY_GUARD_VERSION = 1;
    error StaleRecoveryRelay();

    constructor(bytes32 entryCodeHash, address approvedPaymaster, bytes32 paymasterCodeHash,
        address initialOwner, address[] memory recoveryGuardians, uint256 requiredApprovals, uint48 delay)
        ORIORecoverableGasAccountCore(ORIOBaseGasNetwork.validateEntryPoint(entryCodeHash), approvedPaymaster,
            initialOwner, recoveryGuardians, requiredApprovals, delay)
    {
        ORIOBaseGasNetwork.validatePaymaster(approvedPaymaster, entryCodeHash, paymasterCodeHash);
    }

    /// @notice Gas-quoted relay path; the inherited permissionless path remains available.
    /// @dev Bind the snapshot and deadline on-chain. Gas consent is verified off-chain.
    function finalizeRecoveryFor(bytes32 proposal, uint256 revision, uint256 nonce, uint48 validUntil, address relayer)
        external
    {
        if (msg.sender != relayer || block.timestamp >= validUntil || proposal == bytes32(0)
            || pendingRecovery.authorization != proposal || ownerRevision != revision || recoveryNonce != nonce)
            revert StaleRecoveryRelay();
        // The permissionless base function owns the readyAt and non-reentrancy checks.
        this.finalizeRecovery();
    }
}

contract ORIOBaseRecoverableGasAccountFactory {
    IEntryPoint public immutable entryPoint;
    address public immutable paymaster;
    bytes32 public immutable entryPointCodeHash;
    bytes32 public immutable paymasterCodeHash;

    constructor(bytes32 expectedEntryPointCodeHash, address approvedPaymaster, bytes32 expectedPaymasterCodeHash) {
        entryPoint = ORIOBaseGasNetwork.validateEntryPoint(expectedEntryPointCodeHash);
        ORIOBaseGasNetwork.validatePaymaster(approvedPaymaster, expectedEntryPointCodeHash, expectedPaymasterCodeHash);
        paymaster = approvedPaymaster;
        entryPointCodeHash = expectedEntryPointCodeHash;
        paymasterCodeHash = expectedPaymasterCodeHash;
    }

    function createAccount(address owner, address[] calldata guardians, uint256 threshold, uint48 delay, bytes32 salt)
        external returns (ORIOBaseRecoverableGasAccount account)
    {
        address predicted = getAddress(owner, guardians, threshold, delay, salt);
        if (predicted.code.length > 0) return ORIOBaseRecoverableGasAccount(payable(predicted));
        return new ORIOBaseRecoverableGasAccount{salt:salt}(entryPointCodeHash, paymaster, paymasterCodeHash,
            owner, guardians, threshold, delay);
    }

    function getAddress(address owner, address[] calldata guardians, uint256 threshold, uint48 delay, bytes32 salt)
        public view returns (address)
    {
        bytes32 codeHash = keccak256(abi.encodePacked(type(ORIOBaseRecoverableGasAccount).creationCode,
            abi.encode(entryPointCodeHash, paymaster, paymasterCodeHash, owner, guardians, threshold, delay)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash)))));
    }
}
