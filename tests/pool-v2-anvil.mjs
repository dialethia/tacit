// A pool v2 on a fresh anvil --hardfork prague, for the wallet tests: the hasher, the DEV verifier, a pool with ETH (asset 1, flat cap
// 10 ETH) and SwapEscrow, deployed from forge's artifacts (contracts/poolv2/out) by anvil's account 0. Also a relayer stand-in that speaks
// dapp/pool-v2/relay.js's API and sends from anvil's account 3.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { makeRpc } from '../dapp/pool-v2/scan.js';
import { word, SEL } from '../dapp/pool-v2/abi.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'contracts/poolv2/out');
const BUILD = join(ROOT, 'dapp/circuits/pool-v2/build');
export const WASM = join(BUILD, 'transact_js/transact.wasm'), ZKEY = join(BUILD, 'transact_dev.zkey');
export const UNIT = 10n ** 10n;
export const FEE = 1000n;

/** Missing build outputs, if any (see tests/pool-v2-wallet-e2e.mjs for the steps). */
export const missing = () => [WASM, ZKEY, join(OUT, 'ShieldedPoolV2.sol/ShieldedPoolV2.json')].filter((f) => !existsSync(f));

export async function startPool({ port = 18547 } = {}) {
  const anvil = spawn(join(homedir(), '.foundry/bin/anvil'), ['--hardfork', 'prague', '--port', String(port), '--silent'], { stdio: 'ignore' });
  const stop = () => { try { anvil.kill(); } catch {} };
  process.on('exit', stop);
  const url = `http://127.0.0.1:${port}`;
  const rpc = makeRpc(url, (u, i) => fetch(u, i));
  for (let i = 0; ; i++) {
    try { await rpc('eth_chainId'); break; } catch { if (i > 50) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 200)); }
  }
  const accounts = await rpc('eth_accounts');
  const chainId = BigInt(await rpc('eth_chainId'));
  async function send(from, to, data, value = 0n) {
    const hash = await rpc('eth_sendTransaction', [{ from, ...(to ? { to } : {}), data, value: '0x' + BigInt(value).toString(16), gas: '0x1c9c380' }]);
    let r = null;
    for (let i = 0; !r; i++) {
      r = await rpc('eth_getTransactionReceipt', [hash]);
      if (!r) { if (i > 100) throw new Error(`no receipt for ${hash}`); await new Promise((ok) => setTimeout(ok, 50)); }
    }
    if (r.status !== '0x1') throw new Error(`transaction ${hash} reverted`);
    return r;
  }
  const code = (file, name) => JSON.parse(readFileSync(join(OUT, file, `${name}.json`), 'utf8')).bytecode.object;
  const deploy = async (file, name, args = '') => (await send(accounts[0], null, code(file, name) + args)).contractAddress.toLowerCase();
  const hasher = await deploy('Poseidon2Hasher.sol', 'Poseidon2Hasher');
  const verifier = await deploy('TransactVerifierDEV.sol', 'TransactVerifierDEV');
  const cap = 10n ** 9n;
  const pool = await deploy('ShieldedPoolV2.sol', 'ShieldedPoolV2', word(verifier) + word(hasher) + word(96) + word(1) + [1n, 0n, UNIT, cap, 0n, 0n, cap].map(word).join(''));
  const escrow = await deploy('SwapEscrow.sol', 'SwapEscrow', word(pool));
  const deployBlock = BigInt(await rpc('eth_blockNumber'));
  const balanceOf = async (a) => BigInt(await rpc('eth_getBalance', [a, 'latest']));

  // the relayer stand-in: POST /pool-v2/relay/quote and /submit as JSON, the same answers a real relayer gives
  const relayer = accounts[3];
  const sent = new Map();
  async function relayHandle(path, body) {
    if (path === '/pool-v2/relay/quote') return [200, { relayer, fee: String(FEE), until: Date.now() + 60_000 }];
    if (path === '/pool-v2/relay/submit') {
      if (![pool, escrow].includes(String(body?.to).toLowerCase())) return [400, { error: 'not a pool v2 contract this relayer sends to' }];
      if (![SEL.transact, SEL.lock].includes(String(body.data).slice(2, 10))) return [400, { error: 'not a spend' }];
      try {
        const r = await send(relayer, body.to, body.data);
        sent.set(r.transactionHash, r);
        return [200, { id: r.transactionHash, txHash: r.transactionHash, gasUsed: String(BigInt(r.gasUsed)) }];
      } catch (e) { return [400, { error: e.message }]; }
    }
    return [404, { error: 'unknown path' }];
  }
  const relayFetch = async (u, init = {}) => {
    const [status, j] = await relayHandle(new URL(u).pathname, init.body ? JSON.parse(init.body) : null);
    return new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
  };
  return { url, rpc, send, accounts, chainId, pool, escrow, deployBlock, balanceOf, relayer, sent, relayHandle, relayFetch, stop };
}
