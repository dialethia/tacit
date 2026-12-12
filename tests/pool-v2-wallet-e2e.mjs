// Pool v2 wallet end to end on a real node, with real DEV-key proofs: anvil --hardfork prague, the contracts from forge's artifacts, and the
// wallet modules the card uses (dapp/pool-v2/). Alice shields twice from her Ethereum account, sends Bob a private note through a relayer,
// Bob withdraws part to an Ethereum address, Alice locks a note in SwapEscrow to Bob's adaptor point and Bob claims it (the claim note is
// found by Bob's deposit numbers), and both wallets are then rebuilt from their roots alone and find the same balances.
//
// The relayer here is a stand-in that speaks dapp/pool-v2/relay.js's API in process and sends from anvil's account 3; the page's real
// path is the private route to the relay API, which is not built yet (no server handles /pool-v2/relay/*).
//   (cd contracts/poolv2 && forge build) && dapp/circuits/pool-v2/build.sh && node tools/pool-v2/make-transact-fixture.mjs --reuse   # once
//   node tests/pool-v2-wallet-e2e.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import * as snarkjs from 'snarkjs';
import { secp, keccak_256, bytesToHex } from '../dapp/vendor/tacit-deps.min.js';
import { createPoolV2Wallet } from '../dapp/pool-v2/wallet.js';
import { makeRpc } from '../dapp/pool-v2/scan.js';
import { makeRelay } from '../dapp/pool-v2/relay.js';
import { makeProver } from '../dapp/pool-v2/spend.js';
import { escrowLockExit } from '../dapp/pool-v2/exits.js';
import { selector, word, escrowTerms, topicOf, SEL } from '../dapp/pool-v2/abi.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'contracts/poolv2/out');
const BUILD = join(ROOT, 'dapp/circuits/pool-v2/build');
const WASM = join(BUILD, 'transact_js/transact.wasm'), ZKEY = join(BUILD, 'transact_dev.zkey');
for (const f of [WASM, ZKEY, join(OUT, 'ShieldedPoolV2.sol/ShieldedPoolV2.json')]) {
  if (!existsSync(f)) { console.log(`skip: ${f} is missing (see the header for the build steps)`); process.exit(0); }
}
const PORT = Number(process.env.PORT || 18547);
const URL_ = `http://127.0.0.1:${PORT}`;
const UNIT = 10n ** 10n;
const ETH = 1n;

const anvil = spawn(join(homedir(), '.foundry/bin/anvil'), ['--hardfork', 'prague', '--port', String(PORT), '--silent'], { stdio: 'ignore' });
const stop = () => { try { anvil.kill(); } catch {} };
process.on('exit', stop);
const rpc = makeRpc(URL_, (u, i) => fetch(u, i));
for (let i = 0; ; i++) {
  try { await rpc('eth_chainId'); break; } catch { if (i > 50) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); }
}
const [deployer, aliceEoa, bobEoa, relayer] = await rpc('eth_accounts');
const chainId = BigInt(await rpc('eth_chainId'));

async function send(from, to, data, value = 0n) {
  const hash = await rpc('eth_sendTransaction', [{ from, ...(to ? { to } : {}), data, value: '0x' + value.toString(16), gas: '0x1c9c380' }]);
  let r = null;
  for (let i = 0; !r; i++) {
    r = await rpc('eth_getTransactionReceipt', [hash]);
    if (!r) { if (i > 100) throw new Error(`no receipt for ${hash}`); await new Promise((ok) => setTimeout(ok, 50)); }
  }
  if (r.status !== '0x1') throw new Error(`transaction ${hash} reverted`);
  return r;
}
const code = (file, name) => JSON.parse(readFileSync(join(OUT, file, `${name}.json`), 'utf8')).bytecode.object;
const deploy = async (file, name, args = '') => (await send(deployer, null, code(file, name) + args)).contractAddress;
const balanceOf = async (a) => BigInt(await rpc('eth_getBalance', [a, 'latest']));

// ── contracts ──
const hasher = await deploy('Poseidon2Hasher.sol', 'Poseidon2Hasher');
const verifier = await deploy('TransactVerifierDEV.sol', 'TransactVerifierDEV');
const cap = 10n ** 9n; // 10 ETH in units, flat
const pool = await deploy('ShieldedPoolV2.sol', 'ShieldedPoolV2',
  word(verifier) + word(hasher) + word(96) + word(1) + [ETH, 0n, UNIT, cap, 0n, 0n, cap].map(word).join(''));
const escrow = await deploy('SwapEscrow.sol', 'SwapEscrow', word(pool));
const deployBlock = BigInt(await rpc('eth_blockNumber'));

// ── the relayer stand-in: the relay API in process, sending from account 3 ──
const FEE = 1000n;
const sentBy = new Map();
const relayFetch = async (url, init = {}) => {
  const path = new URL(url).pathname, body = init.body ? JSON.parse(init.body) : null;
  const reply = (j, status = 200) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
  if (path === '/pool-v2/relay/quote') return reply({ relayer, fee: String(FEE), until: Date.now() + 60_000 });
  if (path === '/pool-v2/relay/submit') {
    if (![pool, escrow].map((x) => x.toLowerCase()).includes(String(body.to).toLowerCase())) return reply({ error: 'not a pool v2 contract this relayer sends to' }, 400);
    if (![SEL.transact, SEL.lock].includes(body.data.slice(2, 10))) return reply({ error: 'not a spend' }, 400);
    try {
      const r = await send(relayer, body.to, body.data);
      sentBy.set(r.transactionHash, r);
      return reply({ id: r.transactionHash, txHash: r.transactionHash, gasUsed: String(BigInt(r.gasUsed)) });
    } catch (e) { return reply({ error: e.message }, 400); }
  }
  return reply({ error: 'unknown path' }, 404);
};
const relay = makeRelay({ api: 'https://api.test', chainId: Number(chainId), fetchImpl: relayFetch });
const prove = makeProver({ snarkjs, wasm: WASM, zkey: ZKEY, singleThread: true });
const memStore = () => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) }; };
const rootA = new Uint8Array(32).fill(0xa1), rootB = new Uint8Array(32).fill(0xb0);
const make = (root, store = memStore()) => createPoolV2Wallet({ root, chainId, pool, deployBlock, rpc, relay, prove, store });
const alice = make(rootA), bob = make(rootB);
const steps = [];
const step = (name, extra = '') => { steps.push(name); console.log(`ok - ${name}${extra ? `  (${extra})` : ''}`); };

// 1. Alice shields 0.01 ETH and 0.005 ETH from her account: public deposits into numbered notes (no memo)
for (const units of [1_000_000n, 500_000n]) {
  const c = alice.shieldCall(ETH, units, UNIT);
  const r = await send(aliceEoa, c.to, c.data, c.value);
  step(`Alice shields ${units} units (deposit ${c.deposit})`, `gas ${BigInt(r.gasUsed)}`);
}
await alice.sync();
assert.equal(alice.balance(ETH), 1_500_000n);
assert.equal(alice.nextDeposit(), 2);

// 2. Alice sends Bob 600,000 units through the relayer; the fee comes out of her notes
let t0 = Date.now();
const relayerBefore = await balanceOf(relayer);
const s1 = await alice.send({ to: bob.address, asset: ETH, units: 600_000n });
step('Alice sends Bob 600,000 units privately', `proof + send ${Date.now() - t0} ms, gas ${s1.gasUsed}`);
await alice.sync(); await bob.sync();
assert.equal(bob.balance(ETH), 600_000n);
assert.equal(alice.balance(ETH), 1_500_000n - 600_000n - FEE);
const gas1 = BigInt(sentBy.get(s1.txHash).gasUsed) * BigInt(sentBy.get(s1.txHash).effectiveGasPrice);
assert.equal(await balanceOf(relayer), relayerBefore + FEE * UNIT - gas1);

// 3. Bob withdraws 500,000 units to an Ethereum address
const payee = '0x00000000000000000000000000000000000b0b01';
t0 = Date.now();
const s2 = await bob.withdraw({ recipient: payee, asset: ETH, units: 500_000n });
step('Bob withdraws 500,000 units to an Ethereum address', `proof + send ${Date.now() - t0} ms, gas ${s2.gasUsed}`);
assert.equal(await balanceOf(payee), 500_000n * UNIT);
await bob.sync();
assert.equal(bob.balance(ETH), 600_000n - 500_000n - FEE);

// 4. Alice locks 200,000 units in SwapEscrow to T = t·G (Bob holds t, as the Bitcoin locker would); Bob claims into a numbered note
const tSecret = BigInt('0x' + bytesToHex(keccak_256(new TextEncoder().encode('pool-v2 e2e adaptor secret')))) % secp.CURVE.n;
const T = secp.ProjectivePoint.BASE.multiply(tSecret).toRawBytes(true);
const now = Number(BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp));
const noMemo = '0x' + bytesToHex(keccak_256(new Uint8Array()));
const claimSide = bob.reserveInner(), refundSide = alice.reserveInner();
const { terms, exitData } = escrowLockExit({
  asset: ETH, units: 200_000n, T, deadline: now + 3600,
  claimInner: claimSide.inner, claimMemoHash: noMemo, claimFallback: bobEoa,
  refundInner: refundSide.inner, refundMemoHash: noMemo, refundFallback: aliceEoa,
  btc: { lockHeight: 900_000, tipHeight: 900_000, csvBlocks: 144, confs: 1 }, nowSecs: now,
});
t0 = Date.now();
const s3 = await alice.exitTo({ router: escrow, fn: 'lock', asset: ETH, units: 200_000n, exitData });
step('Alice locks 200,000 units in SwapEscrow to Bob\'s adaptor point', `proof + send ${Date.now() - t0} ms, gas ${s3.gasUsed}`);
const nf0 = s3.tx.nf[0];
const claimData = '0x' + selector('claim(uint256,(uint256,uint64,address,uint64,uint256,bytes32,address,uint256,bytes32,address),uint256,bytes)')
  + word(nf0) + escrowTerms(terms) + word(tSecret) + word(13 * 32) + word(0);
const rc = await send(bobEoa, escrow, claimData);
const claimed = rc.logs.find((l) => l.topics[0] === topicOf('Claimed(bytes32,uint256)'));
assert.equal(BigInt(claimed.data), tSecret, 'the claim publishes t');
step('Bob claims with t; the escrow shields to his numbered note and publishes t', `gas ${BigInt(rc.gasUsed)}`);
await alice.sync(); await bob.sync();
assert.equal(alice.balance(ETH), 1_500_000n - 600_000n - FEE - 200_000n - FEE);
assert.equal(bob.balance(ETH), 600_000n - 500_000n - FEE + 200_000n);

// 5. Recovery from keys alone: new wallets from the same roots, no stored state
const alice2 = make(rootA), bob2 = make(rootB);
await alice2.sync(); await bob2.sync();
assert.equal(alice2.balance(ETH), alice.balance(ETH));
assert.equal(bob2.balance(ETH), bob.balance(ETH));
assert.equal(alice2.nextDeposit(), 2, 'the scan finds every deposit number used on chain (her reserved refund number 2 never was)');
assert.equal(bob2.nextDeposit(), bob.nextDeposit(), 'the claim note took Bob\'s deposit number 0');
assert.equal(bob2.notes(ETH).length, bob.notes(ETH).length);
step('Alice and Bob rebuilt from their roots alone find the same notes', `Alice ${alice2.balance(ETH)} units, Bob ${bob2.balance(ETH)} units`);

await globalThis.curve_bls12381?.terminate?.();
stop();
console.log(`pool-v2 wallet e2e: ${steps.length} steps passed`);
process.exit(0);
