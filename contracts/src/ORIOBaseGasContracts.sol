// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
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

    function enrolledSignatureValid(address signer, bool usesERC1271, bytes32 digest, bytes memory signature)
        internal view returns (bool)
    {
        if (usesERC1271) return SignatureChecker.isValidERC1271SignatureNow(signer, digest, signature);
        (address recovered, ECDSA.RecoverError error,) = ECDSA.tryRecover(digest, signature);
        return error == ECDSA.RecoverError.NoError && recovered == signer;
    }
}

/// @notice Base-only candidate. Starts disabled, with no reserved signer or deposit.
contract ORIOBaseTreasuryPaymaster is ORIOTreasuryPaymasterCore {
    bytes32 public immutable entryPointCodeHash;
    bool public reservationSignerUsesERC1271;

    constructor(bytes32 expectedEntryPointCodeHash, ORIOGovernanceTimelock governance)
        ORIOTreasuryPaymasterCore(ORIOBaseGasNetwork.validateEntryPoint(expectedEntryPointCodeHash), governance)
    {
        entryPointCodeHash = expectedEntryPointCodeHash;
    }

    function _afterReservationSignerConfigured(address signer) internal override {
        reservationSignerUsesERC1271 = signer.code.length != 0;
    }

    function _validReservationSignature(bytes32 digest, bytes memory signature) internal view override returns (bool) {
        return ORIOBaseGasNetwork.enrolledSignatureValid(reservationSigner, reservationSignerUsesERC1271, digest, signature);
    }

    function _validAccountConsent(address account, bytes32 digest, bytes memory signature) internal view override returns (bool) {
        return SignatureChecker.isValidERC1271SignatureNow(account, digest, signature);
    }
}

contract ORIOBaseRecoverableGasAccount is ORIORecoverableGasAccountCore {
    uint256 public constant RECOVERY_RELAY_GUARD_VERSION = 1;
    bool public ownerUsesERC1271;
    error StaleRecoveryRelay();

    constructor(bytes32 entryCodeHash, address approvedPaymaster, bytes32 paymasterCodeHash,
        address initialOwner, address[] memory recoveryGuardians, uint256 requiredApprovals, uint48 delay)
        ORIORecoverableGasAccountCore(ORIOBaseGasNetwork.validateEntryPoint(entryCodeHash), approvedPaymaster,
            initialOwner, recoveryGuardians, requiredApprovals, delay)
    {
        ORIOBaseGasNetwork.validatePaymaster(approvedPaymaster, entryCodeHash, paymasterCodeHash);
        ownerUsesERC1271 = initialOwner.code.length != 0;
    }

    function _afterOwnerRecovery(address newOwner) internal override {
        ownerUsesERC1271 = newOwner.code.length != 0;
    }

    function _validOwnerSignature(bytes32 digest, bytes memory signature) internal view override returns (bool) {
        return ORIOBaseGasNetwork.enrolledSignatureValid(owner, ownerUsesERC1271, digest, signature);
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
    uint256 public constant WALLET_ENROLLMENT_RELAY_VERSION = 1;
    IEntryPoint public immutable entryPoint;
    address public immutable paymaster;
    bytes32 public immutable entryPointCodeHash;
    bytes32 public immutable paymasterCodeHash;
    error StaleWalletEnrollment();
    event WalletEnrolled(address indexed account, address indexed owner, address indexed relayer, bytes32 salt);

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
        return _createAccount(owner, guardians, threshold, delay, salt);
    }

    /// @notice Paid relays succeed only when this call creates the wallet before the authorized deadline.
    function createAccountFor(address owner, address[] calldata guardians, uint256 threshold, uint48 delay,
        bytes32 salt, uint48 validUntil, address relayer) external returns (ORIOBaseRecoverableGasAccount account)
    {
        if (msg.sender != relayer || block.timestamp >= validUntil || getAddress(owner, guardians, threshold, delay, salt).code.length != 0)
            revert StaleWalletEnrollment();
        account = _createAccount(owner, guardians, threshold, delay, salt);
        emit WalletEnrolled(address(account), owner, relayer, salt);
    }

    function _createAccount(address owner, address[] calldata guardians, uint256 threshold, uint48 delay, bytes32 salt)
        private returns (ORIOBaseRecoverableGasAccount)
    {
        return new ORIOBaseRecoverableGasAccount{salt:salt}(entryPointCodeHash, paymaster, paymasterCodeHash, owner,
            guardians, threshold, delay);
    }

    function getAddress(address owner, address[] calldata guardians, uint256 threshold, uint48 delay, bytes32 salt)
        public view returns (address)
    {
        bytes32 codeHash = keccak256(abi.encodePacked(type(ORIOBaseRecoverableGasAccount).creationCode,
            abi.encode(entryPointCodeHash, paymaster, paymasterCodeHash, owner, guardians, threshold, delay)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash)))));
    }
}
