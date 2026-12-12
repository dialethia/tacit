import assert from 'node:assert/strict';
import { settlementStillCurrent } from '../starfish-leader/settlement-state.mjs';
import { calldata, hexOf } from '../starfish-leader/abi.mjs';

const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const selector = name => hexOf(calldata('TacitBlocksV2', name, []));
const parent = word(0xab);
function check(overrides, calls = []) {
  const replies = { head: '0x64', state: word(5), height: word(5), ...overrides };
  const rpc = {
    urls: ['primary', 'secondary'],
    async ask(url, method, params) {
      assert.equal(url, 'primary');
      let field = 'head';
      if (method === 'eth_blockNumber') {
        assert.deepEqual(params, []);
      } else {
        assert.equal(method, 'eth_call');
        field = params[0].data === selector('state') ? 'state' : 'height';
        assert.deepEqual(params, [{ to: 'chain', data: selector(field) }, '0x64']);
      }
      calls.push(field);
      if (replies[field] instanceof Error) throw replies[field];
      return replies[field];
    },
  };
  return settlementStillCurrent(rpc, 'chain', 5, parent);
}

for (const state of [parent, parent.replace('ab', 'AB'), word(3)]) {
  for (const height of [3, 4, 5, 6]) {
    const calls = [];
    const same = state.toLowerCase() === parent;
    assert.equal(await check({ height: word(height), state }, calls), same || height < 5);
    assert.deepEqual(calls, same ? ['head', 'state'] : ['head', 'state', 'height']);
  }
}
for (const field of ['head', 'state', 'height']) {
  await assert.rejects(check({ [field]: Error('offline') }), /offline/);
  for (const bad of [null, undefined, '0x', '0x01', 'junk', {}, false, [field === 'head' ? '0x64' : word(5)]]) {
    await assert.rejects(check({ [field]: bad }), new RegExp('invalid settlement ' + field));
  }
}
await assert.rejects(check({ height: word(1n << 64n) }), /invalid settlement height/);
console.log('settlement state: 12 decisions, 25 malformed responses, 3 read failures passed');
