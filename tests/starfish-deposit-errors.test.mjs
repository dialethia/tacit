// Direct TAC deposit with real wallet terms and simulated permit, proof, node and provider.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initSync, AssetTerms } from '../dapp/starfish/wallet/tacit_wallet_v2.js';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
  const root = ${JSON.stringify(new URL('../dapp/', import.meta.url).href)};
  export function resolve(spec, ctx, next) {
    if (spec.startsWith('/starfish/wallet/')) return next(root + spec.slice(1), ctx);
    return next(spec, ctx);
  }
`));
const { __test: T } = await import('../dapp/starfish/wallet/starfish-v2-wallet.js');

initSync({ module: readFileSync(new URL('../dapp/starfish/wallet/tacit_wallet_v2_bg.wasm', import.meta.url)) });

const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const OWNER = '0x' + '11'.repeat(20);
const SHORT = `tacit2:${'ab'.repeat(32)}`;
const POOL = 250_000_000_000n, SHARES = 250_000_000_000n, CAP = 60_000_000_000_000n, TIP = 17_168n;
const terms = new AssetTerms(2, POOL, SHARES);
const DEPOSIT_FEE = terms.feeForTip(TIP, false);
assert.ok(DEPOSIT_FEE > 0n);

// ---- stand-ins
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } };
const calls = [];                       // every request the page made to the node, in order
globalThis.__tacitV2 = { routeFetch: (url, opts) => globalThis.fetch(url.replace('https://api.tacit.finance/v2-beta', 'http://127.0.0.1:1'), opts) };
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url), method = init.method || 'GET';
  calls.push(`${method} ${u.pathname}`);
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  if (u.pathname === '/fee') return ok({ assets: [{ asset: 2, least: '1000', tip: String(TIP), fee: '0', depositFee: String(DEPOSIT_FEE), pool: String(POOL), shares: String(SHARES), cap: String(CAP) }] });
  if (u.pathname === '/state') return ok({ height: 3, pools: [{ asset: 2, pool: String(POOL), cap: String(CAP) }] });
  if (u.pathname === '/spend') return { ok: false, status, json: async () => ({ error: reason }) };
  return { ok: false, status: 404, json: async () => ({}) };
};
const spentFor = (shares, amount) => ({ depositShares: () => shares, depositAmount: () => amount, body: () => new Uint8Array(32).fill(7), payload: () => new Uint8Array(200).fill(1) });
const wallet = {
  shortAddress: () => SHORT, counters: () => [1n, 0],
  deposit: (_, shares, amount) => spentFor(shares, amount),
};
T.configure({
  owner: OWNER, chainId: 1,
  signErc2612: async () => { calls.push('PERMIT'); return new Uint8Array(65); },
  read: async (to, data) => { const sel = data.slice(2, 10); return sel === 'b5217bb4' ? `0x${word(POOL)}${word(SHARES)}` : sel === '6cc6a48c' ? `0x${word(CAP)}` : `0x${'00'.repeat(32)}`; },
  sendTx: async () => { calls.push('SEND'); throw Error('unexpected send'); },
});

let status = 400, reason;
for (const [response, expected] of [
  ['the mempool is full', /no room/],
  ['too many spends wait on deposits not yet made', /try again later/],
  ['this address already has as many spends waiting on deposits not yet made as it may', /no room/],
  ['this address already has as many spends waiting as it may', /no room/],
  ['it tips 1 units of TAC, less than the 2 this leader takes', /review the fee/],
  ["the spend's proof does not verify", /rejected the deposit proof/],
  ['more bytes than the landing contract queues', /rejected the deposit proof/],
  ['it tips 1 units of TAC, less than the 2 this leader takes https://private.invalid', /request \(400\)/],
  ['the mempool is full https://private.invalid', /request \(400\)/],
  [null, /request \(400\)/],
  [{ message: 'private' }, /request \(400\)/],
]) {
  reason = response;
  calls.length = 0;
  await assert.rejects(T.deposit(wallet, 2, 50_000_000_000n, { confirm: async () => true }), e => {
    assert.match(e.message, expected);
    assert.match(e.message, /not asked to send this deposit transaction/);
    assert.doesNotMatch(e.message, /private|Nothing was sent/);
    return e.status === 400 && e.said;
  });
  assert.deepEqual(calls.filter(c => !c.startsWith('GET')), ['PERMIT', 'POST /spend']);
  assert.deepEqual(T.pendingRead(SHORT), []);
}
reason = 'the mempool is full';
await assert.rejects(T.announce(spentFor(1n, 1n)), e => e.nodeReason === reason && !e.said);
status = 503;
await assert.rejects(T.deposit(wallet, 2, 50_000_000_000n, { confirm: async () => true }), /node returned 503/);
for (const message of ['out of gas', 'intrinsic gas too low', 'UNPREDICTABLE_GAS_LIMIT', 'gas required exceeds allowance',
  'cannot estimate gas', 'gas limit too high', 'gas limit too low', 'max fee per gas less than block base fee']) {
  const text = T.sendFailureText(Error(message + ' https://private.invalid'), 1, 'prepare');
  assert.match(text, /gas problem.*wallet activity/);
  assert.doesNotMatch(text, /private|cap|rate|nothing moved|for this deposit/i);
}

const approval = T.sendFailureText(Error('execution reverted'), 3, 'prepare');
assert.match(approval, /deposit step.*wallet activity/);
assert.doesNotMatch(approval, /new quote|nothing moved/i);
