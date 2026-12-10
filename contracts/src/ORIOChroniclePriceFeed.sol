// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {ORIOPriceRound} from "./ORIORuleReserveOracle.sol";

interface ORIOChronicleSource {
    function wat() external view returns (bytes32);
    function decimals() external view returns (uint8);
    function readWithAge() external view returns (uint256 value, uint256 observationTime);
}

/// @notice Adapts Chronicle's signed observation timestamp to the ORIO round interface.
/// @dev Admission must independently verify the source, its permissions, publication cadence,
///      and any mutable routing behind the pinned bytecode.
contract ORIOChroniclePriceFeed is ORIOPriceRound {
    uint256 public constant MAXIMUM_PRICE_AGE = 300;

    ORIOChronicleSource public immutable source;
    bytes32 public immutable sourceCodeHash;
    bytes32 public immutable feedId;
    uint8 public immutable decimals;

    error InvalidConfiguration();
    error SourceIdentityChanged();
    error InvalidObservation();

    constructor(ORIOChronicleSource chronicle, bytes32 expectedCodeHash, bytes32 expectedFeedId, uint8 precision) {
        if (address(chronicle).code.length == 0 || address(chronicle).codehash != expectedCodeHash
            || expectedFeedId == bytes32(0) || precision > 18
            || chronicle.wat() != expectedFeedId || chronicle.decimals() != precision) revert InvalidConfiguration();
        source = chronicle;
        sourceCodeHash = expectedCodeHash;
        feedId = expectedFeedId;
        decimals = precision;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        if (address(source).codehash != sourceCodeHash || source.wat() != feedId || source.decimals() != decimals) {
            revert SourceIdentityChanged();
        }
        (uint256 value, uint256 observedAt) = source.readWithAge();
        if (value == 0 || value > uint256(type(int256).max) || observedAt == 0 || observedAt > type(uint80).max
            || observedAt > block.timestamp || block.timestamp - observedAt > MAXIMUM_PRICE_AGE) {
            revert InvalidObservation();
        }
        uint80 round = uint80(observedAt);
        return (round, int256(value), observedAt, observedAt, round);
    }
}
