import { calldata, hexOf } from './abi.mjs';

// A lagging primary can show a different parent even when nobody has landed.
// Pin any height check to the same head. settle continues if either read fails.
export async function settlementStillCurrent(rpc, blocks, candidateHeight, preState) {
  const ask = (method, params) => rpc.ask(rpc.urls[0], method, params);
  const tag = await ask('eth_blockNumber', []);
  if (typeof tag !== 'string' || !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(tag)) throw Error('invalid settlement head');
  const read = async (name) => {
    const data = hexOf(calldata('TacitBlocksV2', name, []));
    const value = await ask('eth_call', [{ to: blocks, data }, tag]);
    if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value)) throw Error('invalid settlement ' + name);
    return value;
  };
  if ((await read('state')).toLowerCase() === preState.toLowerCase()) return true;
  const height = BigInt(await read('height'));
  if (height >= 1n << 64n) throw Error('invalid settlement height');
  return height < BigInt(candidateHeight);
}
