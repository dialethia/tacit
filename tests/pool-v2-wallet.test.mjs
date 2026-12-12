// Pool v2 wallet (dapp/pool-v2/): the memo is V2's byte for byte (V2's own fixed vectors), keys and addresses, memo round trips and
// tampering, the scan over events, input selection, and the escrow window the wallet enforces because SwapEscrow cannot.
//   node tests/pool-v2-wallet.test.mjs
import assert from 'node:assert/strict';
import { secp, sha256, bytesToHex, keccak_256 } from '../dapp/vendor/tacit-deps.min.js';
import { ml_kem768 } from '../dapp/vendor/tacit-pq.min.js';
import { seal, open, prf, prf64, scalar, rhoOf, MEMO_LEN } from '../dapp/pool-v2/memo.js';
import { poolKeys, seedFromRoot, decodeAddress, matchesShort, ADDRESS_LEN } from '../dapp/pool-v2/keys.js';
import { Scanner, GAP, WIDE_GAP, LOG_STEP, readLogs } from '../dapp/pool-v2/scan.js';
import { pickInputs } from '../dapp/pool-v2/spend.js';
import { escrowLockExit, claimAllowed, pointAddress, MIN_CLAIM_SECS, CLAIM_SLACK_SECS } from '../dapp/pool-v2/exits.js';
import { encodeTx, exitData, TOPIC, decodeLog } from '../dapp/pool-v2/abi.js';
import { innerOf, leafOf, R } from '../dapp/pool-v2/model.js';

let n = 0;
const t = (name, f) => { f(); n++; };
const G = secp.ProjectivePoint.BASE;

// ── V2's memo, from V2's fixed vectors (contracts/starfish/wallet/src/tests.rs `fixed_vectors`, contracts/starfish/wallet/vectors.mjs) ──
t('memo: V2 fixed vectors', () => {
  const seed = new Uint8Array(32).fill(7);
  const scanPriv = scalar(prf64(seed, 'tacit-v2-scan'));
  const scan = G.multiply(scanPriv).toRawBytes(true);
  const kem = ml_kem768.keygen(prf64(seed, 'tacit-v2-kem'));
  assert.equal(bytesToHex(scan), '0349aeef329bbc7c14fdc0196e7bd03e5cc7091ad57e667b7e551a41e033e0f7e0');
  assert.equal(bytesToHex(sha256(kem.publicKey)), 'c8d24b2ecc93fd0d604580a1dd786ab3f2b2a2189ec587c6ab65ec93b11bf4be');
  const { memo, s } = seal({ scan, ek: kem.publicKey }, 123456789n, new Uint8Array(32).fill(9));
  assert.equal(memo.length, MEMO_LEN);
  assert.equal(bytesToHex(sha256(memo)), 'ba94c79957943bc37deda2b52029fcd42af850324c1b90ca8ae4e65d0da66cb6');
  assert.equal(bytesToHex(s), 'b489e3b979e4169bb799880add27c00db7b7eb95d9386156a639ea50de07481d');
  const o = open({ scanPriv, scan, decaps: (ct) => ml_kem768.decapsulate(ct, kem.secretKey) }, memo);
  assert.equal(o.value, 123456789n);
  assert.equal(bytesToHex(o.s), bytesToHex(s));
});

// ── keys and addresses ──
const rootA = new Uint8Array(32).fill(0xa1), rootB = new Uint8Array(32).fill(0xb0);
const A = poolKeys(rootA), B = poolKeys(rootB);
t('keys: one root, V2 seed, own labels', () => {
  assert.equal(bytesToHex(seedFromRoot(rootA)), bytesToHex(prf(rootA, 'tacit-v2-seed')));
  const again = poolKeys(rootA);
  assert.equal(again.address, A.address);
  assert.equal(again.nk, A.nk);
  assert.notEqual(A.nk, B.nk);
  assert.ok(A.nk > 0n && A.nk < R);
  // pool v2's scan key is not V2's for the same seed
  const v2scan = G.multiply(scalar(prf64(seedFromRoot(rootA), 'tacit-v2-scan'))).toRawBytes(true);
  assert.notEqual(bytesToHex(A.scan), bytesToHex(v2scan));
  assert.notEqual(A.depositInner(0), A.depositInner(1));
  assert.equal(A.depositInner(3), innerOf(A.npk, A.depositRho(3)));
});
t('address: round trip, checksum, short form', () => {
  assert.ok(A.address.startsWith('tacitp2:'));
  assert.equal(A.address.length, 'tacitp2:'.length + 2 * ADDRESS_LEN);
  const d = decodeAddress(A.address.toUpperCase().replace('TACITP2:', 'tacitp2:'));
  assert.equal(d.npk, A.npk);
  assert.equal(bytesToHex(d.scan), bytesToHex(A.scan));
  assert.equal(bytesToHex(d.ek), bytesToHex(A.ek));
  assert.equal(d.short, A.short);
  assert.ok(matchesShort(A.address, A.short));
  assert.ok(!matchesShort(A.address, B.short));
  const flip = (s, i) => s.slice(0, i) + (s[i] === '0' ? '1' : '0') + s.slice(i + 1);
  assert.throws(() => decodeAddress(flip(A.address, 20)), /checksum/);
  assert.throws(() => decodeAddress(A.short), /short address/);
  assert.throws(() => decodeAddress('tacit2:' + A.address.slice(8)), /starts with/);
  assert.throws(() => decodeAddress(A.address.slice(0, -2)), /1,254 bytes/);
});

// ── memos between wallets ──
const asTo = (k) => ({ npk: k.npk, scan: k.scan, ek: k.ek });
t('memo: only the recipient opens it; any changed byte fails', () => {
  const { memo, s } = seal(asTo(B), 600000n, new Uint8Array(32).fill(3));
  const o = open(B, memo);
  assert.equal(o.value, 600000n);
  assert.equal(rhoOf(o.s), rhoOf(s));
  assert.ok(rhoOf(s) < R);
  assert.equal(open(A, memo), null);
  for (const i of [0, 1087, 1088, 1120, 1121, 1128, 1129, 1144, 1145, 1151]) {
    const m = memo.slice(); m[i] ^= 1;
    assert.equal(open(B, m), null, `byte ${i}`);
  }
  assert.equal(open(B, memo.slice(0, 1151)), null);
});

// ── scan over events (no chain) ──
const empty = new Uint8Array();
t('scan: deposits by number, outputs by memo, spends by nullifier, window grows', () => {
  const sc = new Scanner(A);
  let index = 0n;
  const shield = (inner, units, memo = empty, asset = 1n) => sc.apply({ kind: 'Shielded', asset, leaf: leafOf(asset, units, inner), index: (index += 2n) - 2n, units, inner, memo });
  shield(A.depositInner(0), 100n);
  shield(B.depositInner(0), 50n); // someone else's
  shield(A.depositInner(GAP - 1), 7n); // the far end of the window
  shield(A.depositInner(GAP + 5), 9n); // found only because the last one widened the window
  assert.equal(sc.nextDeposit, GAP + 6);
  assert.equal(sc.balance(1n), 116n);
  // a shield whose memo opens to the wallet (a box intent made with a memo) counts by the event's units
  const { s } = seal(asTo(A), 0n, new Uint8Array(32).fill(4));
  const viaMemo = innerOf(A.npk, rhoOf(s));
  shield(viaMemo, 11n, seal(asTo(A), 0n, new Uint8Array(32).fill(4)).memo, 5n);
  assert.equal(sc.balance(5n), 11n);
  // a transfer: one output to A, one to B; it spends A's deposit 0
  const m0 = seal(asTo(A), 30n, new Uint8Array(32).fill(5)), m1 = seal(asTo(B), 70n, new Uint8Array(32).fill(6));
  const out0 = leafOf(1n, 30n, innerOf(A.npk, rhoOf(m0.s))), out1 = leafOf(1n, 70n, innerOf(B.npk, rhoOf(m1.s)));
  const nfSpent = sc.notes[0].nf;
  sc.apply({ kind: 'Transacted', asset: 1n, nf: [nfSpent, 0n], out: [out0, out1], index, memos: [m0.memo, m1.memo] });
  index += 2n;
  assert.equal(sc.balance(1n), 116n - 100n + 30n);
  assert.equal(sc.notes.at(-1).index, index - 2n);
  // a memo that opens to A but names a different leaf is ignored
  sc.apply({ kind: 'Transacted', asset: 1n, nf: [123n, 0n], out: [out0 + 1n, 0n], index, memos: [m0.memo, empty] });
  assert.equal(sc.balance(1n), 46n);
  assert.throws(() => sc.apply({ kind: 'Shielded', asset: 1n, leaf: 1n, index: 0n, units: 1n, inner: 1n, memo: empty }), /expected/);
  assert.equal(sc.tree.next, index + 2n);
});

t('scan: a deposit past the gap is found only by the wider look', () => {
  const events = [{ inner: A.depositInner(2), units: 5n }, { inner: A.depositInner(2 + GAP + 1), units: 8n }]; // numbers 3 .. 22 left unused
  const run = (gap) => {
    const sc = new Scanner(A, { gap });
    events.forEach((e, i) => sc.apply({ kind: 'Shielded', asset: 1n, leaf: leafOf(1n, e.units, e.inner), index: BigInt(2 * i), units: e.units, inner: e.inner, memo: empty }));
    return sc;
  };
  assert.equal(run().balance(1n), 5n, 'the usual window stops 20 past number 2');
  assert.equal(run(WIDE_GAP).balance(1n), 13n, 'the wider look finds number 23');
  assert.equal(run(WIDE_GAP).nextDeposit, 2 + GAP + 2);
  assert.equal(new Scanner(A, { gap: 3 }).gap, GAP, 'never narrower than the usual window');
});
// a route that will not read 50,000 blocks at once: the scan goes on 5,000 at a time
{
  const asked = [];
  const rpc = async (m, [f]) => {
    const span = BigInt(f.toBlock) - BigInt(f.fromBlock) + 1n;
    asked.push(span);
    if (span > LOG_STEP) throw new Error('eth_getLogs covers at most 5000 blocks');
    return [];
  };
  await readLogs(rpc, '0x' + '11'.repeat(20), 1n, 12_000n, 50_000n);
  assert.deepEqual(asked, [12_000n, 5_000n, 5_000n, 2_000n]);
  asked.length = 0;
  await readLogs(async (m, [f]) => { asked.push(BigInt(f.toBlock) - BigInt(f.fromBlock) + 1n); return []; }, '0x' + '11'.repeat(20), 1n, 120_000n, 50_000n);
  assert.deepEqual(asked, [50_000n, 50_000n, 20_000n], 'a route that takes the wide step');
  n++;
}

t('inputs: one note if it covers, else the tightest pair', () => {
  const ns = [5n, 9n, 20n, 3n].map((v, i) => ({ v, nf: BigInt(i) }));
  assert.deepEqual(pickInputs(ns, 8n).map((x) => x.v), [9n]);
  assert.deepEqual(pickInputs(ns, 25n).map((x) => x.v), [20n, 5n]);
  assert.deepEqual(pickInputs(ns, 29n).map((x) => x.v), [20n, 9n]);
  assert.equal(pickInputs(ns, 30n), null);
});

// ── the escrow window (SwapEscrow cannot see the Bitcoin lock) ──
const tPriv = 0x1234567890abcdefn;
const T = G.multiply(tPriv).toRawBytes(true);
const base = {
  asset: 1n, units: 1000n, T, claimInner: 7n, claimMemoHash: '0x' + bytesToHex(keccak_256(empty)), claimFallback: '0x00000000000000000000000000000000000000c1',
  refundInner: 8n, refundMemoHash: '0x' + bytesToHex(keccak_256(empty)), refundFallback: '0x00000000000000000000000000000000000000f1',
};
const now = 1_800_000_000;
// a lock mined at the tip with a 144-block refund: the refund opens no earlier than now + 143 · 300 s
const btc = { lockHeight: 900_000, tipHeight: 900_000, csvBlocks: 144, confs: 1 };
const opens = now + 143 * 300;
t('escrow: the wallet locks only inside the window', () => {
  const ok = escrowLockExit({ ...base, deadline: opens - CLAIM_SLACK_SECS, btc, nowSecs: now });
  assert.equal(ok.exitData.length, 352);
  assert.equal(ok.terms.adaptor, pointAddress(T));
  const late = () => escrowLockExit({ ...base, deadline: opens - CLAIM_SLACK_SECS + 1, btc, nowSecs: now });
  assert.throws(late, /refunded too soon/);
  assert.throws(() => escrowLockExit({ ...base, deadline: now + MIN_CLAIM_SECS - 1, btc, nowSecs: now }), /too little time to claim/);
  assert.throws(() => escrowLockExit({ ...base, deadline: opens - CLAIM_SLACK_SECS, btc: { ...btc, confs: 0 }, nowSecs: now }), /not confirmed/);
  assert.throws(() => escrowLockExit({ ...base, deadline: now + 3600, btc: { ...btc, csvBlocks: 71 }, nowSecs: now }), /under 72 blocks/);
  // blocks mined since the lock count against the window
  assert.throws(() => escrowLockExit({ ...base, deadline: opens - CLAIM_SLACK_SECS, btc: { ...btc, tipHeight: btc.tipHeight + 1 }, nowSecs: now }), /refunded too soon/);
  assert.ok(claimAllowed({ deadline: now + MIN_CLAIM_SECS, nowSecs: now }));
  assert.ok(!claimAllowed({ deadline: now + MIN_CLAIM_SECS - 1, nowSecs: now }));
});
t('escrow: the adaptor address is the Ethereum address of t·G', () => {
  assert.equal(pointAddress(G.toRawBytes(true)).toLowerCase(), '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf'); // t = 1
});

// ── ABI ──
t('abi: the Transaction tuple and exitData layouts', () => {
  const tx = { proof: new Uint8Array(512).fill(1), root: 2n, asset: 1n, nf: [3n, 0n], out: [4n, 5n], recipient: '0x' + '11'.repeat(20), exit: 6n, relayer: '0x' + '22'.repeat(20), fee: 7n, caller: '0x' + '00'.repeat(20), memo0: new Uint8Array(1152).fill(8), memo1: new Uint8Array(1152).fill(9), exitData: exitData.none() };
  const h = encodeTx(tx);
  assert.equal(h.length / 2, 15 * 32 + (32 + 512) + 2 * (32 + 1152) + 32);
  assert.equal(BigInt('0x' + h.slice(0, 64)), 480n);
  assert.equal(exitData.v2Deposit({ v2Asset: '0x' + '00'.repeat(31) + '01', shareCount: 1n, amount: 2n, body: '0x' + 'ab'.repeat(32), refund: '0x' + '33'.repeat(20) }).length, 192);
  const memo = new Uint8Array(1152).fill(0xee);
  const log = { topics: [TOPIC.Shielded, '0x' + '0'.repeat(63) + '5', '0x' + '0'.repeat(24) + '44'.repeat(20)], blockNumber: '0x10', logIndex: '0x2', transactionHash: '0x00',
    data: '0x' + [9n, 10n, 11n, 12n, 160n, 1152n].map((x) => x.toString(16).padStart(64, '0')).join('') + bytesToHex(memo) };
  const e = decodeLog(log);
  assert.equal(e.kind, 'Shielded');
  assert.equal(e.asset, 5n); assert.equal(e.leaf, 9n); assert.equal(e.index, 10n); assert.equal(e.units, 11n); assert.equal(e.inner, 12n);
  assert.equal(e.from, '0x' + '44'.repeat(20));
  assert.equal(bytesToHex(e.memo), bytesToHex(memo));
});

console.log(`pool-v2 wallet: ${n} checks passed`);
