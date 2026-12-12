// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "solady/tokens/ERC20.sol";

/// An 18-decimal token anyone can mint (stands in for txBTC: 1 sat = 1e10 base units).
contract MockToken is ERC20 {
    function name() public pure override returns (string memory) {
        return "Mock txBTC";
    }

    function symbol() public pure override returns (string memory) {
        return "mtxBTC";
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Takes 1% of every transfer (the pool must refuse it: not all of a shield arrives).
contract FeeToken is ERC20 {
    function name() public pure override returns (string memory) {
        return "Fee";
    }

    function symbol() public pure override returns (string memory) {
        return "FEE";
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _afterTokenTransfer(address from, address to, uint256 amount) internal override {
        if (from != address(0) && to != address(0) && amount >= 100) _burn(to, amount / 100);
    }
}

/// A public venue with a settable price: ETH <-> MockToken at `rate` token base units per wei (scaled by 1e18).
contract MockVenue {
    MockToken public immutable token;
    uint256 public rate; // token base units per 1e18 wei
    bool public keepSome; // take less input than offered (exact-in broken)

    constructor(MockToken token_) {
        token = token_;
    }

    function setRate(uint256 r) external {
        rate = r;
    }

    function setKeepSome(bool k) external {
        keepSome = k;
    }

    function ethForToken() external payable {
        uint256 value = msg.value;
        if (keepSome) {
            value -= 1;
            (bool ok,) = msg.sender.call{value: 1}("");
            require(ok);
        }
        token.mint(msg.sender, value * rate / 1e18);
    }

    function tokenForEth(uint256 amountIn) external {
        token.transferFrom(msg.sender, address(this), amountIn);
        (bool ok,) = msg.sender.call{value: amountIn * 1e18 / rate}("");
        require(ok);
    }

    receive() external payable {}
}

/// A verifier that answers what it is told (for stateful fuzzing of the pool's own checks, never for proofs).
contract FlagVerifier {
    bool public answer = true;

    function set(bool a) external {
        answer = a;
    }

    function verifyProof(bytes calldata, uint256[8] calldata) external view returns (bool) {
        return answer;
    }
}

/// A recipient that refuses ETH.
contract RefusesEth {
    receive() external payable {
        revert("no");
    }
}
