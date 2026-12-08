// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ORIOAutonomousControllerCore} from "./ORIOAutonomousController.sol";
import {ORIOPriceRound} from "./ORIORuleReserveOracle.sol";

/// @notice Candidate for a fresh Base mainnet deployment, not a migration of customer reserves.
/// @dev The launch authority commits the release, then opens issuance after ledger reconciliation.
/// It cannot pause after opening, rotate authority, control withdrawals, change valuation or take assets.
contract ORIOBaseLaunchController is ORIOAutonomousControllerCore {
    address public constant NATIVE_BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public immutable launchAuthority;
    bytes32 public launchApprovalDigest;
    bytes32 public launchOpeningDigest;

    error InvalidBaseLaunchConfiguration();
    error InvalidIssuanceActivation();
    error IssuanceNotActivated();
    event LaunchCommitted(bytes32 indexed approvalDigest, uint48 authorizationExpiresAt);
    event IssuanceOpened(bytes32 indexed approvalDigest, bytes32 indexed openingEvidenceDigest, uint48 authorizationExpiresAt);

    constructor(ORIOPriceRound sourceA, ORIOPriceRound sourceB, address company, uint48 period, address authority)
        ORIOAutonomousControllerCore(_baseMaster(), sourceA, sourceB, company, period) {
        if (authority.code.length == 0 || authority == company || authority == address(master)
            || authority == address(sourceA) || authority == address(sourceB)) revert InvalidBaseLaunchConfiguration();
        launchAuthority = authority;
    }

    /// @dev Digest is the public commitment to externally verified exact release approvals.
    /// The immutable authority, not this contract, verifies those approvals before execution.
    function commitLaunch(bytes32 approvalDigest, uint48 authorizationExpiresAt) external {
        if (msg.sender != launchAuthority || launchApprovalDigest != bytes32(0) || approvalDigest == bytes32(0)
            || authorizationExpiresAt <= block.timestamp)
            revert InvalidIssuanceActivation();
        (, bool allowed) = oracle.read();
        if (!allowed) revert InvalidIssuanceActivation();
        launchApprovalDigest = approvalDigest;
        emit LaunchCommitted(approvalDigest, authorizationExpiresAt);
    }

    /// @dev The authority attests the exact finalized ledger and operational opening evidence.
    function openIssuance(bytes32 approvalDigest, bytes32 openingEvidenceDigest, uint48 authorizationExpiresAt) external {
        if (msg.sender != launchAuthority || approvalDigest == bytes32(0) || approvalDigest != launchApprovalDigest
            || openingEvidenceDigest == bytes32(0) || launchOpeningDigest != bytes32(0)
            || authorizationExpiresAt <= block.timestamp) revert InvalidIssuanceActivation();
        (, bool allowed) = oracle.read();
        if (!allowed) revert InvalidIssuanceActivation();
        launchOpeningDigest = openingEvidenceDigest;
        emit IssuanceOpened(approvalDigest, openingEvidenceDigest, authorizationExpiresAt);
    }

    function _baseMaster() private view returns (IERC20Metadata) {
        IERC20Metadata asset = IERC20Metadata(NATIVE_BASE_USDC);
        if (block.chainid != 8453 || address(asset).code.length == 0 || asset.decimals() != 6)
            revert InvalidBaseLaunchConfiguration();
        return asset;
    }

    function _requireIssuance() internal view override {
        if (launchOpeningDigest == bytes32(0)) revert IssuanceNotActivated();
    }
}
