import { calldata, hexOf } from './abi.mjs';

// Both values come from the configured primary at the same Ethereum block.
// Errors propagate to settle(), whose existing policy continues on no answer.
export async function settlementStillCurrent(rpc, blocks, candidateHeight, preState) {
  const ask = (method, params) => rpc.ask(rpc.urls[0], method, params);
  const tag = await ask('eth_blockNumber', []);
  if (!/^0x[0-9a-f]+$/i.test(tag)) throw Error('invalid settlement head');
  const read = name => ask('eth_call', [
    {to: blocks, data: hexOf(calldata('TacitBlocksV2', name, []))}, tag,
  ]);
  const [height, state] = await Promise.all([read('height'), read('state')]);
  if (![height, state].every(v => typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v)))
    throw Error('invalid settlement state');
  return BigInt(height) < BigInt(candidateHeight) || state.toLowerCase() === preState.toLowerCase();
}
