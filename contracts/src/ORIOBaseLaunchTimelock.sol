// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {AccessControlEnumerable} from "@openzeppelin/contracts/access/extensions/AccessControlEnumerable.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {ORIOGovernanceTimelock} from "./ORIOGovernanceTimelock.sol";

/// @notice Launch candidate with complete, block-pinnable role membership.
contract ORIOBaseLaunchTimelock is ORIOGovernanceTimelock, AccessControlEnumerable {
    error OpenLaunchRole();

    constructor(uint256 delay, address[] memory proposers, address[] memory executors)
        ORIOGovernanceTimelock(delay, proposers, executors)
    {}

    function supportsInterface(bytes4 interfaceId)
        public view override(TimelockController, AccessControlEnumerable) returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }

    function _grantRole(bytes32 role, address account)
        internal override(AccessControl, AccessControlEnumerable) returns (bool)
    {
        if (account == address(0)) revert OpenLaunchRole();
        return super._grantRole(role, account);
    }

    function _revokeRole(bytes32 role, address account)
        internal override(AccessControl, AccessControlEnumerable) returns (bool)
    {
        return super._revokeRole(role, account);
    }
}
