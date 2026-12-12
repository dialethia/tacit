import { calldata, hexOf } from './abi.mjs';

// A lagging endpoint can show a different parent even when nobody has landed.
// Restart the whole observation on failover. settle continues if nobody answers.
export async function settlementStillCurrent(rpc, blocks, candidateHeight, preState) {
  let last;
  for (const url of rpc.urls) {
    try { return await observe(rpc, url, blocks, candidateHeight, preState); }
    catch (error) { last = error; }
  }
  throw last;
}

async function observe(rpc, url, blocks, candidateHeight, preState) {
  const deadline = performance.now() + 5000;
  const ask = (method, params) => {
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) throw Error('settlement observation timed out');
    return rpc.ask(url, method, params, { tries: 0, timeoutMs });
  };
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
