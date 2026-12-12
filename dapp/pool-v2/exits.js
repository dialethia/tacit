// The exitData kinds a pool v2 wallet builds, with the checks the contracts cannot make.
//
// ESCROW_LOCK (4), contracts/poolv2/src/SwapEscrow.sol: the Ethereum leg of an ETH <-> sats swap locked to T = t·G, in the live adaptor
// swap's order (dapp/adaptor-xswap.js): the holder of t locks Bitcoin first with a CSV refund; the Ethereum locker locks only after
// that lock confirms, and only with a deadline D such that
//     D - now >= m_claim   and   D + m_slack <= R_open
// where R_open is the earliest the Bitcoin refund could be mined if every block came 300 s apart (btcRefundOpensAt), m_claim = 1,800 s
// and m_slack = 7,200 s (checkEvmDeadline, the live numbers). The escrow cannot see the Bitcoin lock, so this wallet is what enforces it;
// and the claimer's wallet refuses to reveal t with less than m_claim left (claimAllowed), since a claim mined late reverts with t public.
import { keccak_256, secp, bytesToHex } from '../vendor/tacit-deps.min.js';
import { btcRefundOpensAt, checkEvmDeadline } from '../adaptor-xswap.js';
import { exitData } from './abi.js';

export const MIN_CLAIM_SECS = 1800, CLAIM_SLACK_SECS = 7200, MIN_CSV = 72, FAST_BLOCK_SECS = 300;

/** The address of a secp256k1 point (33 or 65 bytes): what SwapEscrow's ecrecover of t·G returns. */
export const pointAddress = (T) => '0x' + bytesToHex(keccak_256(secp.ProjectivePoint.fromHex(T).toRawBytes(false).subarray(1)).subarray(12));

/**
 * ESCROW_LOCK exitData for a lock of `units` of `asset` to the adaptor point T, after checking the Bitcoin lock's window.
 * btc: { lockHeight, csvBlocks, tipHeight, confs } of the confirmed Bitcoin lock this leg answers. Throws with every reason it fails.
 */
export function escrowLockExit({ asset, units, T, deadline, claimInner, claimMemoHash, claimFallback, refundInner, refundMemoHash, refundFallback, btc, nowSecs }) {
  const reasons = [];
  if (!btc || !(btc.confs >= 1)) reasons.push('the Bitcoin lock is not confirmed');
  if (!(btc?.csvBlocks >= MIN_CSV)) reasons.push(`the Bitcoin refund timelock is under ${MIN_CSV} blocks`);
  if (!reasons.length) {
    const btcRefundOpens = btcRefundOpensAt({ lockHeight: btc.lockHeight, csvBlocks: btc.csvBlocks, tipHeight: btc.tipHeight, nowSecs, fastBlockSecs: FAST_BLOCK_SECS });
    reasons.push(...checkEvmDeadline({ deadline, nowSecs, btcRefundOpens, minClaimSecs: MIN_CLAIM_SECS, claimSlackSecs: CLAIM_SLACK_SECS }));
  }
  if (reasons.length) throw Object.assign(new Error(`Not locking: ${reasons.join('; ')}`), { reasons });
  const terms = { asset, units, adaptor: pointAddress(T), deadline, claimInner, claimMemoHash, claimFallback, refundInner, refundMemoHash, refundFallback };
  return { terms, exitData: exitData.escrowLock(terms) };
}

/** Whether the holder of t may still claim: at least m_claim before the deadline. */
export const claimAllowed = ({ deadline, nowSecs }) => deadline - nowSecs >= MIN_CLAIM_SECS;

/** V2_DEPOSIT exitData (V2DepositRouter): the V2 wallet supplies the share count, body and refund for its own spend. */
export const v2DepositExit = (x) => exitData.v2Deposit(x);
