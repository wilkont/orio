// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IORIOReserveSwap} from "./ORIOReserveVault.sol";

/// @notice Token delivery for one immutable, pre-admitted vault and maker.
/// @dev Atomic fixed-rate exchange only. It is not a price oracle, risk
/// trigger, master election, withdrawal controller, or authorization to trade.
contract ORIOFixedReserveExchangeRoute is IORIOReserveSwap, ReentrancyGuard {
    using SafeERC20 for IERC20;
    address public immutable vault;
    address public immutable maker;
    IERC20 public immutable sourceAsset;
    IERC20 public immutable replacementAsset;
    uint256 public immutable numerator;
    uint256 public immutable denominator;
    uint256 public immutable maximumInput;
    uint48 public immutable deadline;
    bool public used;

    error RouteRejected();
    error RouteDeliveryMismatch();
    event ExactReserveExchanged(uint256 sourceUnits, uint256 replacementUnits);

    constructor(address reserveVault, address liquidityMaker, IERC20 source, IERC20 replacement,
        uint256 rateNumerator, uint256 rateDenominator, uint256 maxSource, uint48 validUntil) {
        if (reserveVault.code.length == 0 || liquidityMaker == address(0) || liquidityMaker == reserveVault
            || liquidityMaker == address(this) || address(source) == address(replacement)
            || address(source).code.length == 0 || address(replacement).code.length == 0
            || address(source) == reserveVault || address(replacement) == reserveVault
            || liquidityMaker == address(source) || liquidityMaker == address(replacement)
            || rateNumerator == 0 || rateDenominator == 0 || maxSource == 0
            || validUntil <= block.timestamp) revert RouteRejected();
        vault = reserveVault; maker = liquidityMaker;
        sourceAsset = source; replacementAsset = replacement;
        numerator = rateNumerator; denominator = rateDenominator; maximumInput = maxSource; deadline = validUntil;
    }

    function swap(address previous, address replacement, uint256 units, bytes calldata data) external nonReentrant {
        if (msg.sender != vault || used || block.timestamp >= deadline || data.length != 0
            || previous != address(sourceAsset) || replacement != address(replacementAsset)
            || units == 0 || units > maximumInput) revert RouteRejected();
        uint256 output = Math.mulDiv(units, numerator, denominator);
        if (output == 0) revert RouteRejected();
        uint256 sourceInRoute = sourceAsset.balanceOf(address(this));
        uint256 sourceAtMaker = sourceAsset.balanceOf(maker);
        uint256 replacementAtMaker = replacementAsset.balanceOf(maker);
        uint256 replacementInVault = replacementAsset.balanceOf(vault);
        if (sourceInRoute < units || replacementAtMaker < output) revert RouteRejected();
        used = true;
        replacementAsset.safeTransferFrom(maker, vault, output);
        sourceAsset.safeTransfer(maker, units);
        if (sourceAsset.balanceOf(address(this)) != sourceInRoute - units
            || sourceAsset.balanceOf(maker) != sourceAtMaker + units
            || replacementAsset.balanceOf(maker) != replacementAtMaker - output
            || replacementAsset.balanceOf(vault) != replacementInVault + output) revert RouteDeliveryMismatch();
        emit ExactReserveExchanged(units, output);
    }
}
