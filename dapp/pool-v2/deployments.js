// Pool v2's deployments, by chain id. contracts/poolv2/script/DeployPoolV2.s.sol prints the addresses; an entry is added here once a deploy is
// on chain and read back. Who reads it:
//   - the card (card.js poolV2Config): the entry for POOL_V2_CHAIN when the page passes no config of its own;
//   - the relayer's sender (fulfiller/pool-v2-relay.mjs): POOL_V2_RELAY_CONTRACTS is `contracts` of the chain it sends on;
//   - the keeper's chain reads (worker-relay, EVM_POOL_POOLV2_ADDRS_<chainId>): `contracts.pool`, so a scan may read in wide steps.
//
// An entry:
//   chainId, deployBlock          the pool's first block (the scan starts there)
//   contracts                     { pool, hasher, verifier, escrow, swapRouter, boxes, adapter, v2Router } (null where none)
//   verifier                      'dev' (TransactVerifierDEV: its toxic waste is known, so its proofs prove nothing; test networks only) or
//                                 'ceremony' (the phase-2 key, section 10 of the design)
//   rpc, keeper                   where the page reads the chain: the keeper's sealed /rpc when there is one for the chain, else that node
//   api                           the relay API (/pool-v2/relay/*, on the private route)
//   wasm, wasmSha256, zkey, zkeySha256   the circuit and its proving key; the card checks the bytes against the sha256 before proving
//   logStep                       blocks per log read when the keeper carries pool v2's wider scan (evm-pool-keeper-rpc.js), else omitted
export const POOL_V2_DEPLOYMENTS = Object.freeze({});

// The chain the card shows when nothing else is configured: Sepolia while pool v2 is a preview.
export const POOL_V2_CHAIN = 11155111;

/** The card's config for `chainId`, or null when pool v2 is not deployed there. */
export function deploymentConfig(chainId = POOL_V2_CHAIN, deployments = POOL_V2_DEPLOYMENTS) {
  const d = deployments[String(chainId)];
  if (!d?.contracts?.pool) return null;
  return {
    chainId: String(d.chainId), pool: d.contracts.pool, deployBlock: String(d.deployBlock), rpc: d.rpc, keeper: d.keeper ?? null, api: d.api,
    wasm: d.wasm, wasmSha256: d.wasmSha256, zkey: d.zkey, zkeySha256: d.zkeySha256, ...(d.logStep ? { logStep: String(d.logStep) } : {}),
  };
}
