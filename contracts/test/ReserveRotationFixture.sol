// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ORIOReserveVault} from "../src/ORIOReserveVault.sol";
import {ORIOWithdrawalClaims} from "../src/ORIOWithdrawalClaims.sol";

/// Test plumbing only, no authority design or production controller.
contract ReserveRotationFixture {
    ORIOReserveVault public immutable vault;
    ORIOWithdrawalClaims public immutable oldClaims;
    ORIOWithdrawalClaims public currentClaims;
    constructor(IERC20 master) {
        vault = new ORIOReserveVault(master);
        currentClaims = new ORIOWithdrawalClaims(master);
        oldClaims = currentClaims;
    }
    function collect(address payer,uint256 units,uint256 company) external { vault.collect(payer,units,company); }
    function fund(address recipient,uint256 units,uint256 company) external {
        address[] memory receivers = new address[](1); receivers[0] = address(currentClaims);
        uint256[] memory amounts = new uint256[](1); amounts[0] = units;
        vault.disburse(receivers,amounts,company);
        currentClaims.credit(recipient,units);
    }
    function replace(IERC20 next,address route,bytes calldata data,uint256 minReceived) external {
        vault.migrate(next,route,data,minReceived);
        currentClaims = new ORIOWithdrawalClaims(next);
    }
}
